# Hobbes

Hobbes 是一个本地小说写作环境。正文始终在中心，作者需要时可以叫住 Hobbes，交流结束后回到写作。

## 在 Windows 上运行

安装 Node.js 后，双击项目目录里的 `Hobbes.cmd` 即可启动。首次运行会安装依赖并构建，之后直接打开。更新源码后，运行 `npm.cmd run build` 刷新版本。

开发时使用以下命令。本项目在 Windows x64 上使用 Node.js 26.13 和 npm 11.20。

```powershell
npm.cmd ci
npm.cmd run dev
```

PowerShell 可用 `$env:npm_config_cache` 和 `$env:electron_config_cache` 指定下载缓存。依赖安装在项目的 `node_modules` 中。

## 开始写作

创建全文或分章项目，或在「所有项目」中导入 Word（.docx）和 Markdown（.md）文稿。正文自动保存到本机。功能侧边栏集中提供批注、故事信息、阅读与排版、废稿箱、导出和 Hobbes 互动。没有模型也能写作。

在「模型与隐私」里选择模型，填写服务地址和凭据，点击「检测并保存」。桌面端支持 DeepSeek、OpenAI、Anthropic、Qwen 和 Doubao。使用 HTTPS 中转时，先确认服务地址可信。开启「唤醒 Hobbes」后，后台阅读会向该服务发送作品资料并产生费用。

[项目文档](docs/README.md) 收录产品愿景、使用方式、技术设计和实现状态。
