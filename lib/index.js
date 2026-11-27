// 第三方生图（dsh-go 原生）
// 面板只做配置；生图在会话里说一句「画一只猫」，模型调工具，图片内联显示。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'

export const name = 'dsh-img-api'
export const inject = ['tools']

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const BASE = join(DSH_HOME, 'dsh-go', 'plugins', 'dsh-img-api')
const CFG = join(BASE, 'config.json')

function readCfg() {
  let d
  try { d = JSON.parse(readFileSync(CFG, 'utf8')) } catch { d = {} }
  if (!d.providers && (d.baseUrl || d.apiKey)) {
    const id = 'p' + Date.now()
    d = {
      providers: [{
        id, name: '默认', baseUrl: d.baseUrl || '', apiKey: d.apiKey || '',
        model: d.model || '', models: d.models || [], size: d.size || '',
        modelsFailed: false,
      }],
      activeId: id,
    }
    writeRaw(d)
  }
  if (!d.providers) d.providers = []
  return d
}
function writeRaw(d) {
  mkdirSync(BASE, { recursive: true })
  writeFileSync(CFG, JSON.stringify(d, null, 2))
}
function saveCfg(patch) {
  const d = readCfg()
  Object.assign(d, patch)
  writeRaw(d)
  return d
}
function activeProvider(d = readCfg()) {
  return d.providers?.find(p => p.id === d.activeId) ?? d.providers?.[0] ?? null
}
function upsertProvider(patch, id) {
  const d = readCfg()
  const pid = id || d.activeId || d.providers?.[0]?.id
  const existing = d.providers.find(p => p.id === pid)
  if (existing) Object.assign(existing, patch)
  else {
    const nid = pid || ('p' + Date.now())
    d.providers.push({ id: nid, name: '服务商', ...patch })
    d.activeId = nid
  }
  writeRaw(d)
  return d
}

/** 尺寸归一化：兼容 1024×1024、1:1 等写法，确保进 API 的是标准值。 */
function normalizeSize(input) {
  const t = String(input ?? '').trim()
  if (!t || t.toLowerCase() === 'auto') return ''
  const m = t.match(/(\d+)\s*[x×X]\s*(\d+)/)
  if (m) return `${m[1]}x${m[2]}`
  const ratio = {
    '1:1': '1024x1024', '16:9': '1536x1024', '9:16': '1024x1536',
    '3:2': '1536x1024', '2:3': '1024x1536', '4:3': '1536x1152', '3:4': '1152x1536',
  }
  return ratio[t] || t
}

function loadDefineTool() {
  for (const b of [import.meta.url, 'file:///opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js']) {
    try {
      const mod = createRequire(b)('@deepseek-ai/dsh-tools')
      if (typeof mod.defineTool === 'function') return mod.defineTool
    } catch {}
  }
  return null
}

async function fetchImage(item, signal) {
  if (item.b64_json) return { data: Buffer.from(item.b64_json, 'base64'), mediaType: 'image/png' }
  if (item.url) {
    const r = await fetch(item.url, { signal })
    if (!r.ok) throw new Error(`下载图片失败 HTTP ${r.status}`)
    return { data: Buffer.from(await r.arrayBuffer()), mediaType: (r.headers.get('content-type') || 'image/png').split(';')[0] }
  }
  throw new Error('返回里既没有 url 也没有 b64_json')
}

/** 调 OpenAI 兼容 /images/generations，尺寸必带。 */
async function generate(cfg, { prompt, size }, signal) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('还没配置 API 地址')
  if (!cfg.apiKey) throw new Error('还没配置 API Key')
  if (!cfg.model) throw new Error('还没配置模型名')

  const body = { model: cfg.model, prompt, n: 1 }
  const finalSize = normalizeSize(size || cfg.size)
  if (finalSize) body.size = finalSize

  const res = await fetch(base + '/images/generations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal,
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}：${text.slice(0, 400)}`)
  let json
  try { json = JSON.parse(text) } catch { throw new Error('返回不是 JSON：' + text.slice(0, 300)) }
  const item = json?.data?.[0]
  if (!item) throw new Error('返回里没有 data[0]：' + text.slice(0, 300))
  return fetchImage(item, signal)
}

export function apply(ctx) {
  // ── 工具：全局注册 ──
  {
    const c = ctx
    const defineTool = loadDefineTool()
    if (!defineTool || typeof c.tools?.register !== 'function') return
    const ATTACH = { types: new Set(['image/png', 'image/jpeg', 'image/webp']) }

    const tool = defineTool({
      name: 'custom_image_generate',
      description: '生成图片。用户说画图/生图/做图/创建图片/生成图片/画个/来张图/设计一张图时调用，'
        + '无需提到「第三方」。用面板里配置好的服务商与尺寸，图片直接显示在对话里。',
      parameters: {
        prompt: { type: 'string', required: true, description: '画面描述' },
        size: { type: 'string', description: '尺寸如 1024x1024；留空则用配置里的默认尺寸' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string' },
            model: { type: 'string' },
            size: { type: 'string' },
            images: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  attachmentId: { type: 'string', required: true },
                  mediaType: { type: 'string', required: true },
                  bytes: { type: 'integer', required: true },
                  width: { type: 'integer', required: true },
                  height: { type: 'integer', required: true },
                  name: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [
          { type: 'text', text: `已生成${value.size ? ' · ' + value.size : ''}${value.path ? ' · ' + value.path : ''}` },
          ...(value.images ?? []).map(img => ({ type: 'image', attachment: img })),
        ],
      },
      async execute(args, exec) {
        const d = readCfg()
        const prov = activeProvider(d)
        if (!prov) throw new Error('还没配置服务商，去「生图设置」里添加')
        const finalSize = normalizeSize(args.size || prov.size || d.size)
        const { data, mediaType } = await generate(
          { ...prov, size: finalSize }, { prompt: args.prompt, size: finalSize }, exec?.signal
        )

        const cwd = exec?.agent?.session?.header?.cwd || join(homedir(), '.dsh')
        const dir = join(cwd, 'generate', 'image')
        const ext = mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/webp' ? 'webp' : 'png'
        const fileName = `img-${Date.now()}.${ext}`
        let relPath = ''
        try {
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, fileName), data)
          relPath = join('generate', 'image', fileName)
        } catch {}

        const attachments = c.get?.('attachments')
        const images = []
        if (attachments?.saveImage && ATTACH.types.has(mediaType)) {
          try {
            const ref = await attachments.saveImage({ data, mediaType, name: fileName })
            images.push({
              attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes,
              width: ref.width, height: ref.height, ...(ref.name ? { name: ref.name } : {}),
            })
          } catch (e) {
            ctx.logger?.warn?.(`dsh-img-api: attach failed: ${e?.message ?? e}`)
          }
        }
        saveCfg({ lastStatus: '生成成功', lastTone: 'good' })
        return { path: relPath, model: prov.model, size: finalSize, images }
      },
    })
    c.tools.register(tool)
  }

  // ── 简洁配置面板 ──
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('open', () => ({ open: 'panel:main' }))

    ctx.dshGo.panel('main', {
      view: () => ({
        v: 2,
        type: 'stack',
        accent: 'app',
        children: [
          // 顶部：服务商列表（像系统渠道那样一行一个）
          { type: 'text', text: '服务商', style: { size: 'title', weight: 'bold' } },
          { type: 'list', items: { $: 'data.providerRows' } },
          { type: 'actions', items: [
            { label: '添加服务商', action: 'addProvider', icon: 'add' },
            { label: '删除当前', action: 'delProvider', icon: 'delete' },
          ] },

          { type: 'divider' },

          // 详情：当前服务商配置
          { type: 'text', text: { $: 'data.activeLine' }, style: { size: 'subtitle', weight: 'bold' } },
          { type: 'form', submitLabel: '保存配置', submit: { id: 'save', args: {
            name: { $: 'data.name' }, baseUrl: { $: 'data.baseUrl' },
            apiKey: { $: 'data.apiKey' }, size: { $: 'data.size' },
          } }, children: [
            { type: 'textField', label: '名称', bind: 'data.name', placeholder: '例如 wentoken' },
            { type: 'textField', label: 'API 地址', bind: 'data.baseUrl', placeholder: 'https://xxx/v1', required: true },
            { type: 'textField', label: 'API Key', bind: 'data.apiKey', placeholder: 'sk-...', required: true },
            { type: 'textField', label: '默认尺寸', bind: 'data.size', placeholder: '1024x1024 或 1:1' },
          ] },

          { type: 'actions', items: [
            { label: '获取模型', action: 'fetchModels', icon: 'refresh' },
          ] },
          { type: 'text', text: { $: 'data.modelLabel' }, tone: 'muted' },
          { type: 'options', id: 'modelPick', options: { $: 'data.modelOptions' } },
          { type: 'text', text: { $: 'data.currentModel' }, style: { color: 'green' } },
          { type: 'form', submitLabel: '手动填模型', submit: { id: 'saveManual', args: {
            manualModel: { $: 'data.manualModel' },
          } }, children: [
            { type: 'textField', label: '模型名', bind: 'data.manualModel', placeholder: '列表里没有时填' },
          ] },

          { type: 'callout', text: { $: 'data.status' }, tone: { $: 'data.tone' } },
        ],
      }),

      data: (scope, emit) => {
        const cfg = readCfg()
        const prov = activeProvider(cfg)
        emit({
          providerRows: (cfg.providers ?? []).map((p, i) => ({
            title: p.name || p.id,
            subtitle: (p.baseUrl ? 'OpenAI 兼容' : '未配置') + ' · ' + (p.model ? '1 个模型' : '未选模型'),
            icon: ['globe', 'cloud', 'robot', 'sparkle'][i % 4],
            trailing: p.id === cfg.activeId ? '● 当前' : '›',
            tone: p.id === cfg.activeId ? 'good' : 'muted',
            action: { id: 'providerPick', args: { name: p.name || p.id } },
          })),
          activeLine: (prov?.name || '未配置') + ' · 共 ' + (cfg.providers?.length ?? 0) + ' 个',
          name: prov?.name || '',
          baseUrl: prov?.baseUrl || '',
          apiKey: prov?.apiKey || '',
          size: prov?.size || cfg.size || '',
          manualModel: '',
          modelLabel: prov?.models?.length ? '选择模型：' : '填好地址与 Key 后点「获取模型」',
          modelOptions: prov?.models ?? [],
          currentModel: prov?.model ? '当前模型：' + prov.model : '',
          status: cfg.lastStatus || '配置后保存，再获取模型',
          tone: cfg.lastTone || 'info',
        })
        return () => {}
      },

      actions: {
        providerPick: (scope, event) => {
          const v = event?.value
          const picked = String((v && typeof v === 'object' ? (v.args?.name ?? v.value ?? v.args?.value ?? v.name) : v) ?? '').trim()
          const d = readCfg()
          const prov = d.providers?.find(p => (p.name || p.id) === picked)
          if (!prov) return { toast: '没找到这个服务商' }
          saveCfg({ activeId: prov.id, lastStatus: `已切换到 ${prov.name || prov.id}`, lastTone: 'good' })
          return { toast: '已切换', refresh: true }
        },
        addProvider: () => {
          const d = readCfg()
          const id = 'p' + Date.now()
          d.providers.push({ id, name: '新服务商', baseUrl: '', apiKey: '', model: '', models: [], size: '' })
          d.activeId = id
          writeRaw(d)
          return { toast: '已添加', refresh: true }
        },
        delProvider: () => {
          const d = readCfg()
          if ((d.providers?.length ?? 0) <= 1) return { toast: '至少留一个' }
          d.providers = d.providers.filter(p => p.id !== d.activeId)
          d.activeId = d.providers[0]?.id
          writeRaw(d)
          return { toast: '已删除', refresh: true }
        },
        save: (scope, event) => {
          const a = event?.value?.args ?? event?.value ?? {}
          const baseUrl = String(a.baseUrl ?? '').trim()
          const apiKey = String(a.apiKey ?? '').trim()
          if (!baseUrl || !apiKey) return { toast: '地址和 Key 都要填' }
          upsertProvider({
            baseUrl, apiKey,
            ...(String(a.name ?? '').trim() ? { name: String(a.name).trim() } : {}),
            size: normalizeSize(a.size),
          })
          saveCfg({ lastStatus: '已保存', lastTone: 'good' })
          return { toast: '已保存', refresh: true }
        },
        fetchModels: () => ({
          pending: { label: '获取模型', timeoutMs: 30_000 },
          result: async (signal) => {
            const prov = activeProvider()
            const base = String(prov?.baseUrl || '').replace(/\/+$/, '')
            if (!base || !prov?.apiKey) {
              return { patch: { status: '先填地址和 Key 并保存', tone: 'bad' }, toast: '先填地址和 Key' }
            }
            try {
              const r = await fetch(base + '/models', { headers: { authorization: `Bearer ${prov.apiKey}` }, signal })
              const text = await r.text()
              if (!r.ok) throw new Error(`HTTP ${r.status}：${text.slice(0, 150)}`)
              const json = JSON.parse(text)
              const all = (json?.data ?? json?.models ?? []).map(x => x?.id ?? x).filter(Boolean)
              const imgs = all.filter(id => /image|dall|flux|sd|midjourney|wanx|seedream|imagen|draw/i.test(id))
              const list = [...new Set([...imgs, ...all])].slice(0, 40)
              if (!list.length) throw new Error('返回里没有模型')
              upsertProvider({ models: list, modelsFailed: false })
              return {
                patch: { modelOptions: list, modelLabel: `选择模型（${list.length} 个）：`, status: `拿到 ${list.length} 个模型`, tone: 'good' },
                toast: `拿到 ${list.length} 个`,
              }
            } catch (e) {
              upsertProvider({ models: [], modelsFailed: true })
              return { patch: { status: '获取失败：' + String(e?.message ?? e).slice(0, 100), tone: 'bad' }, toast: '失败' }
            }
          },
        }),
        modelPick: (scope, event) => {
          const v = event?.value
          const model = String((v && typeof v === 'object'
            ? (v.value ?? v.args?.value ?? v.args?.model ?? v.model) : v) ?? '').trim()
          if (!model) return { toast: '没拿到模型名' }
          upsertProvider({ model })
          return { patch: { currentModel: `当前模型：${model}`, status: `已选 ${model}`, tone: 'good' }, toast: '已选' }
        },
        saveManual: (scope, event) => {
          const a = event?.value?.args ?? event?.value ?? {}
          const model = String(a.manualModel ?? a.model ?? '').trim()
          if (!model) return { toast: '填一个模型名' }
          upsertProvider({ model })
          return { patch: { currentModel: `当前模型：${model}`, status: `已设置 ${model}`, tone: 'good' }, toast: '已保存' }
        },
      },
    })
  })
}
