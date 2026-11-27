// 第三方生图（dsh-go 原生）。
//
// 设计成和官方生图插件一样的两段式：
//   · 面板里只配置：API 地址 / Key / 模型名 / 尺寸（外加默认尺寸）
//   · 生图在会话里说一句「画一只猫」，模型调 image_generate，图片内联显示
//
// 与官方插件的区别只有一个：模型名和地址完全自定义，不锁白名单。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'

export const name = 'dsh-img-api'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const BASE = join(DSH_HOME, 'dsh-go', 'plugins', 'dsh-img-api')
const CFG = join(BASE, 'config.json')

export const inject = ['tools']

function readCfg() {
  let d
  try { d = JSON.parse(readFileSync(CFG, 'utf8')) } catch { d = {} }
  // 迁移旧格式：单个 {baseUrl,apiKey,model,...} → {providers:[...], activeId}
  if (!d.providers && (d.baseUrl || d.apiKey)) {
    const id = 'p' + Date.now()
    const legacy = {
      id, name: '默认',
      baseUrl: d.baseUrl || '', apiKey: d.apiKey || '',
      model: d.model || '', models: d.models || [],
      size: d.size || '', modelsFailed: d.modelsFailed || false,
    }
    d = { providers: [legacy], activeId: id, size: d.size || '', lastStatus: d.lastStatus || '', lastTone: d.lastTone || '' }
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
/** 当前激活的服务商对象 */
function activeProvider(d = readCfg()) {
  return d.providers?.find(p => p.id === d.activeId) ?? d.providers?.[0] ?? null
}
/** 增/改一个服务商 */
function upsertProvider(patch, id) {
  const d = readCfg()
  const pid = id || d.activeId || (d.providers?.[0]?.id)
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

/** 找引擎的 defineTool（工具定义必须经它编译成 JSON Schema）。 */
function loadDefineTool() {
  const bases = [import.meta.url, 'file:///opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js']
  for (const b of bases) {
    try {
      const mod = createRequire(b)('@deepseek-ai/dsh-tools')
      if (typeof mod.defineTool === 'function') return mod.defineTool
    } catch {}
  }
  return null
}

/** 从返回里取出图片字节与媒体类型。支持 url 和 b64_json 两种。 */
async function fetchImage(item, signal) {
  if (item.b64_json) {
    const data = Buffer.from(item.b64_json, 'base64')
    return { data, mediaType: 'image/png' }
  }
  if (item.url) {
    const r = await fetch(item.url, { signal })
    if (!r.ok) throw new Error(`下载图片失败 HTTP ${r.status}`)
    const mediaType = r.headers.get('content-type') || 'image/png'
    return { data: Buffer.from(await r.arrayBuffer()), mediaType: mediaType.split(';')[0] }
  }
  throw new Error('返回里既没有 url 也没有 b64_json')
}

/** 调 OpenAI 兼容的 /images/generations。 */
async function generate(cfg, { prompt, size }, signal) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('还没配置 API 地址，去「生图设置」里填')
  if (!cfg.apiKey) throw new Error('还没配置 API Key，去「生图设置」里填')
  if (!cfg.model) throw new Error('还没配置模型名，去「生图设置」里填')

  const body = { model: cfg.model, prompt, n: 1 }
  const finalSize = size || cfg.size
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
  // ── 工具：会话里说「画一只猫」就会调它 ──
  ctx.inject(['tools'], (c) => {
    const defineTool = loadDefineTool()
    if (!defineTool || typeof c.tools?.register !== 'function') return

    const ATTACH = { types: new Set(['image/png', 'image/jpeg', 'image/webp']) }

    const tool = defineTool({
      name: 'custom_image_generate',
      description: '生成图片：把提示词发给用户在「生图设置」里配置好的图片 API，图片直接显示在对话里。'
        + '只要用户要求画图/生图/做图/创建图片/生成图片/出一张图/来张图/画个/设计一张图，就调用本工具，'
        + '不需要用户提到「第三方」或「自定义」。'
        + '尺寸留空则使用配置里的默认值。',
      parameters: {
        prompt: { type: 'string', required: true, description: '画面描述' },
        size: { type: 'string', description: '尺寸如 1024x1024；留空用默认' },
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
        // 内联显示：文字 + 图片附件
        render: (_args, value) => [
          { type: 'text', text: value.path ? `已生成：${value.path}` : '已生成图片' },
          ...(value.images ?? []).map(img => ({ type: 'image', attachment: img })),
        ],
      },
      async execute(args, exec) {
        const cfg = readCfg()
        const prov = activeProvider(cfg)
        if (!prov) throw new Error('还没配置服务商，去「生图设置」里添加')
        const { data, mediaType } = await generate({ ...prov, size: prov.size || cfg.size }, { prompt: args.prompt, size: args.size }, exec?.signal)

        // 存一份到工作区 generate/image，方便复用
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

        // 注册成附件，才能在对话里内联显示
        const attachments = c.get?.('attachments')
        const images = []
        if (attachments?.saveImage && ATTACH.types.has(mediaType)) {
          try {
            const ref = await attachments.saveImage({ data, mediaType, name: fileName })
            images.push({
              attachmentId: ref.attachmentId,
              mediaType: ref.mediaType,
              bytes: ref.bytes,
              width: ref.width,
              height: ref.height,
              ...(ref.name ? { name: ref.name } : {}),
            })
          } catch (e) {
            ctx.logger?.warn?.(`dsh-img-api: attach failed: ${e?.message ?? e}`)
          }
        }

        saveCfg({ lastStatus: '上次生成成功', lastTone: 'good' })
        return { path: relPath, model: prov.model, size: args.size || prov.size || cfg.size || '', images }
      },
    })
    c.tools.register(tool)
  })

  // ── dsh-go 原生面板：只做配置 ──
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('open', () => ({ open: 'panel:main' }))

    ctx.dshGo.panel('main', {
      view: () => ({
        v: 2,
        type: 'stack',
        children: [
          { type: 'text', text: '第三方生图', style: { size: 'title', weight: 'bold' } },
          { type: 'text', text: '选服务商 → 填地址和 Key → 获取模型 → 点选模型。之后在对话里说「画一只猫」。', tone: 'muted' },

          // 服务商切换
          { type: 'text', text: { $: 'data.activeName' }, tone: 'muted' },
          { type: 'options', id: 'providerPick', options: { $: 'data.providerOptions' } },
          { type: 'actions', items: [
            { label: '新增服务商', action: 'addProvider' },
          ] },

          // 配置当前服务商
          { type: 'form', submitLabel: '保存地址和 Key', submit: { id: 'save', args: { baseUrl: { $: 'data.baseUrl' }, apiKey: { $: 'data.apiKey' }, name: { $: 'data.name' } } }, children: [
            { type: 'textField', label: '名称', bind: 'data.name', placeholder: '如 wentoken / 硅基流动' },
            { type: 'textField', label: 'API 地址', bind: 'data.baseUrl', placeholder: 'https://wentoken.net/v1', required: true },
            { type: 'textField', label: 'API Key', bind: 'data.apiKey', placeholder: 'sk-...', required: true },
          ] },

          { type: 'actions', items: [
            { label: '获取模型列表', action: 'fetchModels' },
          ] },
          { type: 'text', text: { $: 'data.modelLabel' }, tone: 'muted' },
          { type: 'text', text: { $: 'data.currentModel' }, tone: 'good' },
          { type: 'options', id: 'modelPick', options: { $: 'data.modelOptions' } },

          { type: 'form', submitLabel: '手动指定模型', submit: { id: 'saveManual', args: { manualModel: { $: 'data.manualModel' } } }, children: [
            { type: 'textField', label: '模型名', bind: 'data.manualModel', placeholder: '列表里没有时才填' },
          ] },
          { type: 'text', text: { $: 'data.manualHint' }, tone: 'muted' },

          { type: 'form', submitLabel: '保存尺寸', submit: { id: 'saveSize', args: { size: { $: 'data.size' } } }, children: [
            { type: 'textField', label: '默认尺寸', bind: 'data.size', placeholder: '1024x1024' },
          ] },

          { type: 'callout', text: { $: 'data.status' }, tone: { $: 'data.tone' } },
          { type: 'text', text: { $: 'data.endpoint' }, tone: 'muted' },
          { type: 'actions', items: [
            { label: '测试连接', action: 'test' },
            { label: '删除当前服务商', action: 'delProvider' },
          ] },
        ],
      }),

      data: (scope, emit) => {
        const cfg = readCfg()
        const prov = activeProvider(cfg)
        const maskedKey = prov?.apiKey
          ? String(prov.apiKey).slice(0, 6) + '…' + String(prov.apiKey).slice(-4)
          : '未填'
        emit({
          activeName: `当前服务商：${prov?.name || '未配置'}（共 ${cfg.providers?.length ?? 0} 个）`,
          providerOptions: (cfg.providers ?? []).map(p => p.name || p.id),
          name: prov?.name || '',
          baseUrl: prov?.baseUrl || '',
          apiKey: prov?.apiKey || '',
          size: prov?.size || cfg.size || '',
          manualModel: '',
          currentModel: prov?.model ? `已填入模型名：${prov.model}` : '还没选模型',
          modelLabel: prov?.model ? '点列表可换模型：' : (prov?.models?.length ? '点一个模型：' : '填好地址和 Key 后点「获取模型列表」'),
          modelOptions: prov?.models ?? [],
          manualHint: prov?.modelsFailed ? '没返回模型列表，请在上面手动填' : '',
          savedSummary: prov?.baseUrl ? `已保存：${prov.baseUrl} · Key ${maskedKey} · 模型 ${prov.model || '未选'}` : '还没有保存配置',
          status: cfg.lastStatus || '选服务商 → 填地址 Key → 获取模型',
          tone: cfg.lastTone || 'info',
          endpoint: '请求地址：' + (prov?.baseUrl ? String(prov.baseUrl).replace(/\/+$/, '') + '/images/generations' : '（填好地址后显示）'),
        })
        return () => {}
      },

      actions: {
        // 切换服务商
        providerPick: (scope, event) => {
          const v = event?.value
          const picked = String((v && typeof v === 'object' ? (v.value ?? v.args?.value) : v) ?? '').trim()
          const d = readCfg()
          const prov = d.providers?.find(p => (p.name || p.id) === picked)
          if (!prov) return { toast: '没找到这个服务商' }
          saveCfg({ activeId: prov.id, lastStatus: `已切换到：${prov.name || prov.id}`, lastTone: 'good' })
          return { toast: '已切换', refresh: true }
        },

        // 新增服务商
        addProvider: () => {
          const d = readCfg()
          const id = 'p' + Date.now()
          d.providers.push({ id, name: '新服务商', baseUrl: '', apiKey: '', model: '', models: [], size: '' })
          d.activeId = id
          writeRaw(d)
          return { toast: '已新增，填地址和 Key', refresh: true }
        },

        // 删除当前服务商
        delProvider: () => {
          const d = readCfg()
          if ((d.providers?.length ?? 0) <= 1) return { toast: '至少保留一个服务商' }
          d.providers = d.providers.filter(p => p.id !== d.activeId)
          d.activeId = d.providers[0]?.id
          writeRaw(d)
          return { toast: '已删除', refresh: true }
        },

        // 保存当前服务商的地址和 Key
        save: (scope, event) => {
          const a = event?.value?.args ?? event?.value ?? {}
          const baseUrl = String(a.baseUrl ?? '').trim()
          const apiKey = String(a.apiKey ?? '').trim()
          const name = String(a.name ?? '').trim()
          if (!baseUrl || !apiKey) return { toast: '地址和 Key 都要填' }
          upsertProvider({ baseUrl, apiKey, ...(name ? { name } : {}) })
          saveCfg({ lastStatus: '已保存。点「获取模型列表」', lastTone: 'good' })
          return { toast: '已保存', refresh: true }
        },

        // 拉取模型：结果里 patch 回面板，立即刷新
        fetchModels: () => ({
          pending: { label: '获取模型列表', timeoutMs: 30_000 },
          result: async (signal) => {
            const d = readCfg()
            const prov = activeProvider(d)
            const base = String(prov?.baseUrl || '').replace(/\/+$/, '')
            if (!base || !prov?.apiKey) {
              return { patch: { status: '先填地址和 Key 并保存', tone: 'bad' }, toast: '先填地址和 Key' }
            }
            try {
              const r = await fetch(base + '/models', {
                headers: { authorization: `Bearer ${prov.apiKey}` }, signal,
              })
              const text = await r.text()
              if (!r.ok) throw new Error(`HTTP ${r.status}：${text.slice(0, 150)}`)
              const json = JSON.parse(text)
              const all = (json?.data ?? json?.models ?? []).map(x => x?.id ?? x).filter(Boolean)
              const imgs = all.filter(id => /image|dall|flux|sd|midjourney|wanx|seedream|imagen|draw/i.test(id))
              const list = [...new Set([...imgs, ...all])].slice(0, 40)
              if (!list.length) throw new Error('返回里没有模型')
              upsertProvider({ models: list, modelsFailed: false })
              return {
                patch: { modelOptions: list, modelLabel: `点一个模型（${list.length} 个）：`, status: `拿到 ${list.length} 个模型，点选即可填入`, tone: 'good' },
                toast: `拿到 ${list.length} 个模型`,
              }
            } catch (e) {
              upsertProvider({ models: [], modelsFailed: true })
              return { patch: { status: '获取失败：' + String(e?.message ?? e).slice(0, 100), tone: 'bad' }, toast: '获取失败' }
            }
          },
        }),

        // 点选模型：立即填入
        modelPick: (scope, event) => {
          const v = event?.value
          const model = String((v && typeof v === 'object' ? (v.value ?? v.args?.value ?? v.args?.model ?? v.model) : v) ?? '').trim()
          if (!model) return { toast: '没拿到模型名' }
          upsertProvider({ model })
          return { patch: { currentModel: `已填入模型名：${model}`, status: `已选择：${model}`, tone: 'good' }, toast: '已填入' }
        },

        // 手动指定
        saveManual: (scope, event) => {
          const a = event?.value?.args ?? event?.value ?? {}
          const model = String(a.manualModel ?? a.model ?? '').trim()
          if (!model) return { toast: '填一个模型名' }
          upsertProvider({ model })
          return { patch: { currentModel: `已填入模型名：${model}`, status: `已设置：${model}`, tone: 'good' }, toast: '已保存' }
        },

        // 尺寸
        saveSize: (scope, event) => {
          const a = event?.value?.args ?? event?.value ?? {}
          const size = String(a.size ?? '').trim()
          upsertProvider({ size })
          return { patch: { status: '尺寸已保存', tone: 'good' }, toast: '已保存' }
        },

        test: () => ({
          pending: { label: '测试连接', timeoutMs: 30_000 },
          result: async (signal) => {
            const prov = activeProvider()
            try {
              const r = await fetch(String(prov?.baseUrl || '').replace(/\/+$/, '') + '/models', {
                headers: { authorization: `Bearer ${prov?.apiKey}` }, signal,
              })
              return r.ok
                ? { patch: { status: '连接成功', tone: 'good' }, toast: '成功' }
                : { patch: { status: `连接失败 HTTP ${r.status}`, tone: 'bad' }, toast: '失败' }
            } catch (e) {
              return { patch: { status: '连接失败：' + String(e?.message ?? e).slice(0, 100), tone: 'bad' }, toast: '失败' }
            }
          },
        }),
      },
    })
  })
}
