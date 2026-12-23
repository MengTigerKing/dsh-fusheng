# 浮声 · DSH Voice Agent

Windows 上的 DeepSeek Harness 悬浮语音助手。单击鲸鱼展开，点击波纹用键盘聊天，按住头像拖动。右键头像可以上传自己的 GIF 或静态图片。大任务可以交给独立的 DSH 会话，前台继续聊天。

**启用前请留意权限。** 插件为自己的语音会话和独立后台任务自动设置 DSH 完全权限（`danger-full-access`），包括从聊天框提交的指令。任务可以按 DSH 和系统授予的权限操作电脑、文件和网络。请只在受信任的设备和环境中使用。可在插件页停用浮声。

## 安装

适用于 Windows 上的 DeepSeek Harness Desktop，已针对 DSH 0.3.0-rc.4 适配。安装包名为 `dsh-voice-agent`。以下两种方式任选一种。

1. 打开 **插件 → 添加插件**，在“包名或地址”中粘贴下方地址，核对来源后安装并启用。

   ```text
   git+https://github.com/MengTigerKing/dsh-fusheng.git#v0.1.4
   ```

2. 如需从“发现”安装，在 **插件 → 实验性插件** 中开启 **自定义插件索引**，进入 **发现 → 添加索引源**，粘贴下方地址。搜索“浮声”，核对来源为 `MengTigerKing/dsh-fusheng` 后安装并启用。

   ```text
   https://raw.githubusercontent.com/MengTigerKing/dsh-fusheng/main/index.json
   ```

也可以从 [Releases](https://github.com/MengTigerKing/dsh-fusheng/releases/latest) 下载 `.tgz`，在“添加插件”中输入这个文件的完整路径。首次安装需要联网获取依赖和 Electron 运行时。Git 安装方式还需要本机可使用 Git。已经安装同名本地开发版的用户可以继续使用原来的安装。

## 首次启动没有出现悬浮窗时

首次启动需要下载 Electron 44 运行时。如果 GitHub 下载不通，可在完全退出 DSH 后，在 PowerShell 中运行以下命令。示例使用 npm 中国镜像并沿用 Electron 包内的校验值。两个环境变量只在当前 PowerShell 会话生效。

```powershell
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_CUSTOM_DIR = 'v{{ version }}'
```

在同一个窗口里用 `& '你的安装目录\DeepSeek Harness.exe'` 启动 DSH。请替换为电脑上实际的程序路径。等下载完成后，重新启用浮声。

## 使用

- 在 DSH 启用官方语音输入并安装本地 SenseVoice 模型。点击“开始聆听”后允许使用麦克风。没有语音识别模型时仍可点击波纹打字。
- 插件自带离线唤醒模型。启用后会持续使用麦克风在本机识别关键词。用“大肥鱼”或“你好大肥鱼”唤醒，说“退下”结束连续对话，之后仍可再次唤醒。安装前保存过自定义词表的用户，可在设置的“语音控制词”中按需补充“大肥鱼”。
- 在“设置 → 常规”中选择 4 款御姐或 4 款 Q 版动图。首次点击从[大肥鱼图库](https://dshgif.hicp.fun/)下载个人收藏到本机，请遵守图库使用说明。下载成功后离线可用，鼠标移出悬浮窗时显示静帧。
- 在「设置 → 对话」中拖动字号滑杆，消息正文可调为 12–24 px，默认 14 px。思考复杂度可选 `low`、`high`、`max`，默认 `high`。设置保存在本机。新消息和新后台任务使用发送时选定的档位，运行中的任务保持原档位。模型不支持时沿用当前设置。
- 设置里可以修改唤醒、打断、退下用语，切换深浅主题、聊天记录和语音回复。千问和本地 Matcha 支持调整语速。
- 在 DSH 归档“DSH 语音助手”后，浮声会在原工作区自动新建同名主任务。归档记录保留，新任务从空白对话开始。已提交的指令不会自动重发，排队中的消息会继续发送。独立后台任务各自运行。
- 试试说“后台帮我整理项目文档”，再问“查看后台任务”。独立任务使用自己的对话，和语音会话共享工作目录。
- 使用本机 Matcha 时，在 **设置 → 语音播报** 下载约 197 MB 模型。使用云端“千问实时语音”时，在同一页面保存阿里云百炼北京地域的 API Key。密钥由 Windows 加密保存在当前用户配置里。换机后请重新输入密钥。

## 接入本地千问

当前源码提供本地千问接口。已发布的 v0.1.4 尚未包含此功能。模型、音色、桥接脚本和运行环境需自行准备。没有可用显卡或显卡检测失败时，设置中的“本地千问”会禁用并显示原因。仅使用 CPU 的电脑可选本地 Matcha。

1. 准备可信的本机推理目录，根目录下放置 `qwen-local.py`，并提供 `python\python.exe` 或 `.venv\Scripts\python.exe`。两者都有时优先使用前者。模型和依赖由该目录内的引擎管理。
2. 在 Windows 的用户环境变量中将 `DSH_QWEN_TTS_HOME` 设为这个目录的本地绝对路径。完全退出并重新启动 DSH。
3. 在 **设置 → 语音播报 → 本地千问** 选择音色和语速，点击“试听”。播报文字交给所选目录的脚本处理，请确认它按你的要求在本机运行。合成失败时保留文字回复，浮声不会切换到云端播报。

接入其他本机引擎时，桥接脚本需要支持以下协议。

- 插件以引擎目录为工作目录，运行 `python.exe -u qwen-local.py`。进程可复用，切换播报来源或取消合成时可能被终止。
- 标准输入为 UTF-8 编码的 JSON，每段文字一行，例如 `{"text":"你好","speed":1.2,"voice":"en_voice"}`。语速为 0.5 至 2.0，音色标识为 `en_voice` 或 `cn_voice`，由引擎映射到本机音色。
- 每个请求对应一行标准输出。成功时返回 `{"pcm":"…"}`，其中 `pcm` 为 24 kHz 单声道、有符号 16 位小端 PCM 的 Base64 字符串，无 WAV 文件头。失败时返回 `{"error":true}`。日志仅写入标准错误。

## 数据与服务

识别使用本地 SenseVoice，转写文字和打字内容交给 DSH 处理。开启云端朗读后，待播报文字会发送到所选服务并可能计费。包内包含 [Apache 2.0 授权的唤醒模型](src/voice/kws/NOTICE.md)。SenseVoice、云服务凭据和第三方头像均不随包发布。

首次启用浮声时，Windows 会优先在 `D:\DSHData\dsh-voice-agent\voice` 创建模型目录。`kws` 存放随包的离线唤醒模型，`tts` 用于在“语音播报”中按需下载的 Matcha 模型。已有的本地播报模型会继续使用。没有 D 盘、目录不可写或自定义了 `DSH_HOME` 时，播报模型使用插件数据目录下的 `voice\tts`，唤醒可直接使用随包模型。

配置和日志默认存放在 `%USERPROFILE%\.dsh\dsh-voice-agent`，自定义了 `DSH_HOME` 时使用该目录下的 `dsh-voice-agent`。诊断日志为数据目录下的 `runtime.log`。反馈问题时只提供错误码，请勿发送密钥或整个配置目录。

本项目由社区维护。[DSH 自定义插件索引说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/user/guide/plugin-market.zh.md)
