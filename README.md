# dsh-img-api

给 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 手机 App 用的第三方生图插件。

官方生图插件把模型名锁在内置白名单里，这个插件不锁：**任意 OpenAI 兼容 API 地址 + 任意模型名 + 自己的 Key**，支持多个服务商切换，配置面板能自动拉取模型列表点选。

## 功能

- 服务商列表式面板：每行一个服务商（图标 + 名称 + 当前标记），点一行切换
- 各服务商独立保存地址、Key、模型、尺寸
- 点「获取模型」自动拉取 `/models`，列表即时刷新
- 点模型名即自动填入，不用手打
- 尺寸自动归一化：`1024×1024`、`1:1`、`16:9` 都会转成标准值再发给接口
- 生图工具全局注册，换会话照样可用
- 配置持久化到 `~/.dsh/dsh-go/plugins/dsh-img-api/config.json`
- 生图在对话里完成：说「画一只猫」即可，图片内联显示

## 安装

手机本机引擎（profile 为 `web`）：

```sh
git clone <本仓库地址> dsh-img-api
dsh plugin --profile web add ./dsh-img-api
```

装完在 App 的「设置 → 插件」里确认已启用，并**重启一次引擎**让工具生效。

## 用法

1. 打开面板（输入框上方「生图设置」胶囊，或「插件」页签里的「第三方生图」）
2. 填服务商名称、API 地址（如 `https://xxx/v1`）、API Key，点「保存地址和 Key」
3. 点「获取模型列表」，在列表里点一个模型（自动填入）
4. 需要就点「保存尺寸」，如 `1024x1024`
5. 回到对话里说「画一只猫」，图片直接显示在对话里

## 安全说明

- **API Key 只保存在本机 `config.json`，已在 `.gitignore` 中排除，不会进仓库。**
- 配置写到插件安装目录下的 `config.json`，只有本机能读到。
- 插件把提示词发给你在面板里填的服务商；除此之外不联网、不读取对话内容。
- 请不要把填了 Key 的 `config.json` 提交或分享出去。如果 Key 曾出现在公开聊天里，去服务商后台撤销换新。

## 请求格式

生图走 OpenAI 兼容的 `POST {baseUrl}/images/generations`，body 为 `{ model, prompt, n, size? }`，带 `Authorization: Bearer <Key>`。返回支持 `data[0].url` 或 `data[0].b64_json`。

拉模型列表走 `GET {baseUrl}/models`，解析 `data[]` 或 `models[]` 里的 `id`。

## 许可

MIT
