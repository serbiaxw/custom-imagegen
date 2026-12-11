# custom-imagegen (酒馆原生体验 × 多提供商自定义生图 v1.0.0)

专为 **SillyTavern / 云酒馆** 打造的自定义多提供商生图扩展：完整复刻酒馆自带生图的**魔法棒子菜单、7 种场景模式、角色专属外貌前缀、生图前微调弹窗与原生消息画廊展示**，底层接入任意自定义 OpenAI / Gemini / 中转站生图 API。

## 核心功能

- **魔法棒（✨）子菜单 & 7 大生图模式**：
  - 角色全身 (`you`)、角色的脸 (`face`)、用户 (`me`)、整个故事 (`scene`)、最后一条消息 (`last`)、最后一条原始消息 (`raw_last`)、纯背景 (`background`)，外加自由输入提示词。
- **角色专属外貌锁定**：
  - 按角色卡自动保存正面/负面外貌前缀，支持一键从长角色卡中段精准提取外貌/穿着，或让 AI 直接总结成固定 Tag，从此不再画错发色和衣服。
- **三种提示词引擎 + 思维链过滤**：
  - 支持酒馆同款 `generateQuietPrompt`、`generateRaw` 独立推理，以及独立快速提示词模型（不占主对话通道），自动清理 `<think>` 思考过程。
- **酒馆原生画廊 & 本地持久化**：
  - 使用酒馆原生 `MEDIA_DISPLAY.GALLERY` 与 `saveBase64AsFile`，支持放大镜、消息切换、删除、左右翻页及同步进酒馆图库。
- **多中转站无缝调度**：
  - 支持 `images/generations`、`chat/completions`（流式 SSE）、Gemini 原生 `:generateContent`，自动切换、随时取消、按模式自动适配横竖比例。

## 斜杠命令

- `/cimg [you|face|me|scene|last|raw_last|background|自定义提示词]`
