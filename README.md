# 波陶算牌器 (Warframe Portau Solver)

简体中文 | [English](README.en.md)

给 [Warframe 官网波陶小游戏](https://www.warframe.com/en/tau/fornax#portau) 做的本地算牌工具，包含**单文件离线网页**、**Chrome / Edge 官网实时浮窗扩展**和**离线策略模型**。

所有计算都在本地完成，不联网，也只使用牌桌上公开可见的信息（桌面牌位、自己手牌、当前分数和已知弃牌），不注入任何游戏进程，但请仍然在不使用时彻底关闭拓展并重启电脑避免Warframe游戏进程误判Python/NodeJS推理进程

## 直接开用

从 [Releases](https://github.com/fuzeofficlal/warframe-portau-solver/releases/latest) 下载。

- **离线网页版 (`portau.html`)**：下载后直接双击用浏览器打开，点好桌面和手牌就能算下一步。
- **浏览器实时浮窗 (`portau-chrome.zip`)**：解压后以开发者模式加载到 Chrome 或 Edge，在官网波陶牌桌点一下扩展图标，会自动读牌并随回合刷新建议。详细装法看 [extension/README.md](extension/README.md)。
- **源码包 (`portau-release.zip`)**：包含求解器、扩展源码和导出的策略模型权重。

离线页和浮窗都可以在语言菜单选 **中文** 或 **English**，默认跟随浏览器语言。离线页会记住选择，点浮窗的**打开完整版**也会带入当前语言和牌局。

## 支持的计算模式

- **快速 / 高精度**：蒙特卡洛抽样模拟暗牌与牌库，估算各打法的终局胜率。
- **树搜索**：在抽样世界里顺着玩家可见状态往后多推演几步，结合上界剪枝和终局缓存。
- **策略模型**：离线训练好的轻量策略网络（已直接内嵌进 `portau.html` 与扩展包），毫秒级给出参考走法。模型训练与命令行推理说明见 [rl/README.md](rl/README.md)。

## 本地构建与测试

需要 Node.js（18+）：

```bash
# 跑规则与求解器单测
node --test model.test.cjs

# 重新生成离线单文件 portau.html 与扩展目录 portau-chrome/
node build.cjs
```

## 目录说明

- `index.html` / `app.js` / `style.css` / `i18n.js`：网页界面、交互与中英文案
- `model.js` / `solver.js` / `policy.js` / `worker-handler.js`：波陶规则引擎、蒙特卡洛与树搜索求解器、本地策略推理
- `build.cjs`：构建脚本（自动计算内联 CSP 哈希并组装离线版与扩展目录）
- `extension/`：Chrome / Edge 实时浮窗扩展源码
- `rl/`：批量对局环境、策略训练、导出脚本与预训练权重

## 声明

本项目为社区自制工具，与 Digital Extremes / Warframe 无官方关联不涉及任何2035功能。
代码采用 [MIT License](LICENSE) 开源。
