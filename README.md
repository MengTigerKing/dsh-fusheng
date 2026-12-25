# 浮声 · DSH Voice Agent

浮声是 Windows 上的 DeepSeek Harness Desktop 悬浮语音助手。开启聆听后，说“你好大肥鱼”就能唤醒浮声。你可以说话或打字，打开桌面字幕查看回复。把耗时的任务交给独立的 DSH 会话后，仍能继续聊天。Windows x64 用户下载本地 ZONOS3 模型后，可从七种朗读音色中任选一种。

单击鲸鱼展开，点击波纹用键盘聊天，按住头像拖动。右键头像可以上传自己的 GIF 或静态图片。

**启用前请留意权限。** 插件为自己的语音会话和独立后台任务自动设置 DSH 完全权限（`danger-full-access`），包括从聊天框提交的指令。任务可以按 DSH 和系统授予的权限操作电脑、文件和网络。请只在受信任的设备和环境中使用。可在插件页停用浮声。

## 安装

适用于 Windows 上的 DeepSeek Harness Desktop，已针对 DSH 0.3.0-rc.4 适配。安装包名为 `dsh-voice-agent`。以下两种方式任选一种。

1. 打开 **插件 → 添加插件**，在“包名或地址”中粘贴以下任一地址，核对来源后安装并启用。

   **Gitee（国内推荐）**

   ```text
   git+https://gitee.com/menghuwang/dsh-fusheng.git#main
   ```

   **GitHub**

   ```text
   git+https://github.com/MengTigerKing/dsh-fusheng.git#main
   ```

2. 如需从“发现”安装，在 **插件 → 实验性插件** 中开启 **自定义插件索引**，进入 **发现 → 添加索引源**，粘贴下方地址。搜索“浮声”，核对来源为 `MengTigerKing/dsh-fusheng` 后安装并启用。

   ```text
   https://raw.githubusercontent.com/MengTigerKing/dsh-fusheng/main/index.json
   ```

以上两种方式包含 0.1.5 的同版本更新。如已安装旧版 0.1.5，请用上面的 Git 地址重新安装，以获得 Electron 国内镜像和自动重试、七种音色、即时回复和可拖动字幕。

如需早期打包版本，可以从 [Releases](https://github.com/MengTigerKing/dsh-fusheng/releases/latest) 下载 `.tgz`，在“添加插件”中输入这个文件的完整路径。首次安装需要联网获取依赖和 Electron 运行时。Git 安装方式还需要本机可使用 Git。已经安装同名本地开发版的用户可以继续使用原来的安装。

## 首次启动与下载重试

浮声首次启动时会在独立进程中下载 Electron 44，使用 Electron 包内的校验值验证下载。默认先用国内 npmmirror 镜像，失败后等待 1 秒重试，再失败则等待 3 秒改用 GitHub 官方源。每次最多等待 3 分钟。已有完整运行时会直接启动。

如果三次都失败，本次只停止启动悬浮窗。你可以继续使用 DSH，网络恢复后在“插件”中停用再启用浮声即可重试。可在 DSH 数据目录下的 `dsh-voice-agent/runtime.log` 查看 `electron-download-failed` 和 `overlay-start-failed` 记录。

已配置 `ELECTRON_MIRROR` 时，首次尝试使用指定镜像和可选的 `ELECTRON_CUSTOM_DIR`，后两次依次使用 npmmirror 和官方源。

## 使用

- 在 DSH 启用官方语音输入并安装本地 SenseVoice 模型。点击“开始聆听”后允许使用麦克风。没有语音识别模型时仍可点击波纹打字。
- 插件自带离线唤醒模型。启用后会持续使用麦克风在本机识别关键词。用“大肥鱼”或“你好大肥鱼”唤醒，说“退下”结束连续对话，之后仍可再次唤醒。安装前保存过自定义词表的用户，可在设置的“语音控制词”中按需补充“大肥鱼”。
- 在“设置 → 常规”中选择 4 款御姐或 4 款 Q 版动图。首次点击从[大肥鱼图库](https://dshgif.hicp.fun/)下载个人收藏到本机，请遵守图库使用说明。下载成功后离线可用，鼠标移出悬浮窗时显示静帧。
- 在「设置 → 对话」中拖动字号滑杆，消息正文可调为 12–24 px，默认 14 px。思考复杂度可选「即时回复」、`low`、`high`、`max`，默认 `high`。设置保存在本机。新消息和新后台任务使用发送时选定的档位，运行中的任务保持原档位。「即时回复」优先关闭思考，简单问题先说结论。模型不支持时尝试 `low`，再沿用当前设置。需要调用工具的任务仍会等待结果。
- 在 **设置 → 字幕** 打开桌面滚动字幕。点 **调整位置**，拖动桌面上的字幕，再点 **完成**。没有播报时也能用示例文字定位。平时鼠标可穿透字幕，播报结束或打断后自动隐藏。段内换句时间根据文字和停顿估算。
- 字幕字号可调为 16–48 px，默认 28 px。点色块分别设置当前句、上下句和背景。将「背景不透明度」调至 0% 即可隐藏底色。「恢复位置」和「恢复默认样式」可以单独使用。
- 设置里可以修改唤醒、打断、退下用语，切换深浅主题、聊天记录和语音回复。本地 Matcha、本地 ZONOS3 和云端千问实时语音分别保存各自的语速。
- 在 DSH 归档“DSH 语音助手”后，浮声会在原工作区自动新建同名主任务。归档记录保留，新任务从空白对话开始。已提交的指令不会自动重发，排队中的消息会继续发送。独立后台任务各自运行。
- 试试说“后台帮我整理项目文档”，再问“查看后台任务”。独立任务使用自己的对话，和语音会话共享工作目录。
- 在 **设置 → 语音播报** 选择任一已就绪的模型即可试听，播放期间可点击“停止试听”。DSH 官方朗读沿用 DSH 的音色和语速。
- 使用 Matcha 时，在语音播报设置里下载约 197 MB 的本地模型。使用云端“千问实时语音”时，点击[百炼平台 API](https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key)获取北京地域的 API Key，再回到设置里保存。密钥由 Windows 加密保存在当前用户配置里。换机后请重新输入密钥。

## 本地 ZONOS3

从 v0.1.5 起，Windows x64 用户可以在本机使用 ZONOS3 合成语音。

打开 **设置 → 语音播报 → 本地 ZONOS3**，点击 **下载模型**。浮声优先从[魔搭 ModelScope](https://modelscope.cn/models/Zyphra/ZONOS3-Mini) 下载约 1.16 GB 的模型。单个文件下载或校验失败时，会自动从 Hugging Face 重试该文件，本次已校验通过的文件无需重下。下载时可查看进度、取消或重试。

Windows x64 插件已内置推理程序、SoX 和播音男、颓丧女、活泼女、播音女、凑企鹅1、凑企鹅2、活泼女2 七个音色。

在“推理设备”中选择“自动”“GPU”或“CPU”。自动模式优先使用 Vulkan GPU，启动失败时改用 CPU。手动选择时只使用指定设备。切换设备会重新加载同一份模型，无需重新下载。选择音色和语速后点击“试听”。本地合成失败时保留文字回复。

模型默认保存在 `D:\DSHData\dsh-voice-agent\voice\zonos3\model`。没有 D 盘或设置了 `DSH_HOME` 时，使用插件数据目录下的 `voice\zonos3\model`。旧版 `portable` 语音包仍可用。使用独立启动的 9884 服务时，设备由该服务管理。

## 数据与服务

识别使用本地 SenseVoice，转写文字和打字内容交给 DSH 处理。开启云端朗读后，待播报文字会发送到所选服务并可能计费。包内包含 [Apache 2.0 授权的唤醒模型](src/voice/kws/NOTICE.md)。SenseVoice、云服务凭据和第三方头像均不随包发布。

首次启用浮声时，Windows 会优先在 `D:\DSHData\dsh-voice-agent\voice` 创建模型目录。`kws` 存放随包的离线唤醒模型，`tts` 用于在“语音播报”中按需下载的 Matcha 模型。已有的本地播报模型会继续使用。没有 D 盘、目录不可写或自定义了 `DSH_HOME` 时，播报模型使用插件数据目录下的 `voice\tts`，唤醒可直接使用随包模型。

配置和日志默认存放在 `%USERPROFILE%\.dsh\dsh-voice-agent`，自定义了 `DSH_HOME` 时使用该目录下的 `dsh-voice-agent`。诊断日志为数据目录下的 `runtime.log`。反馈问题时只提供错误码，请勿发送密钥或整个配置目录。

本项目由社区维护。[DSH 自定义插件索引说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/user/guide/plugin-market.zh.md)
