# custom-imagegen (自定义生图 Multi-Provider)

适用于 SillyTavern / 云酒馆的多提供商自定义生图扩展，支持 `images/generations`、`chat/completions` 出图、Gemini 原生 `generateContent`，以及多中转站故障自动切换。

## 主要特性

- **准确贴合当前角色卡对话**：支持 `generateRaw` 独立推理 / 独立快速提示词模型，自动携带角色卡外貌、故事背景与玩家人设，清理 `<think>` 思考过程、状态栏及旧图片，精准绘制当前最新回合画面。
- **多提示词格式支持**：可选英文关键词（Flux/SD）、英文自然语言（GPT-Image/Gemini）、中文自然语言（Seedream/Kolors/Qwen），支持预览并直接微调后再生成。
- **消息快捷按钮 & 无污染插入**：每条消息旁均可一键生成该楼层对应的插图，默认附加到消息媒体栏（`extra.media`），并自动将 Base64 转存为酒馆本地图片文件避免聊天体积膨胀。
- **更稳更快的接口调度**：支持 SSE 流式读取、随时取消请求、401/403/429 快速跳过无效重试、Base URL 自动补全 `/v1`。

## 命令

- `/cimg [可选提示词]`：按指定提示词（或当前对话场景）生成图片并插入聊天。
