# 波陶算牌器 · 官网实时浮窗

简体中文 | [English](#english)

在 Warframe 官网的波陶牌桌上直接挂一个小浮窗，自动读当前牌面和手牌，轮到你时即时给出建议。全程只看牌桌上公开可见的牌，全部在本地算，不联网。

## 安装方法

1. 解压扩展压缩包，拿到包含 `manifest.json` 的文件夹。
2. 在 Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`），打开右上角的**开发者模式**。
3. 点**加载已解压的扩展程序**，选刚才解压出来的文件夹就行。如果是覆盖更新旧版本，回扩展页点一下**重新加载**即可。

## 怎么用

- 打开 [Warframe 官网波陶牌桌](https://www.warframe.com/en/tau/fornax#portau)，点浏览器右上角的扩展图标把浮窗叫出来。
- 开局、出牌、换牌、重开下把都会跟着自动刷新，不用手动输。
- 浮窗从可见的出牌、换牌、重抽、分数和牌背数量推断牌堆剩余数量，并核对官网的换牌和重抽按钮。
- 「此局模拟胜率」是当前候选走法的估算。「本页」战绩记录浮窗开启期间在当前页面结束的对局。
- 按住浮窗标题栏可以拖动位置；点**收起**只留一行标题（后台照常更新）；点**关闭**就会停止读牌。刷新官网页面后，再点一次扩展图标即可重新打开。

- 在浮窗的语言菜单可切换 **中文** 或 **English**。

## 模式说明

- 默认跑**快速**模拟，也可以随时切到**树搜索**或秒出结果的**策略模型**。树搜索会结合刚完成的回合和追踪到的牌堆数量。
- 想看所有候选打法的详细胜率对比，或者打到一半才开浮窗、需要补标「刚换的」那张牌，点**打开完整版**，会把当前局面直接带过去。

## English

The live overlay reads the visible board and your own hand on the official Warframe Portau table and suggests moves on your turn. Calculations run locally.

### Install

1. Extract `portau-chrome.zip` and locate the folder containing `manifest.json`.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge, then turn on **Developer mode**.
3. Click **Load unpacked** and select the extracted folder. When replacing the files in a previously loaded folder, click **Reload** on the extensions page.

### Use the overlay

- Open the [official Warframe Portau table](https://www.warframe.com/en/tau/fornax#portau) and click the extension icon.
- Suggestions update automatically when you start a round, play, trade, or start the next round. The overlay estimates the draw pile from visible plays, trades, redraws, scores, and card backs. It also checks whether the official trade and redraw controls are available.
- The **Simulated win rate** estimates how often a candidate move wins the current round. The **This page** record counts rounds that finished while the overlay was open on this page.
- Drag the title bar to move the overlay. **Collapse** keeps updates running. **Close** stops the overlay from reading the table. Click the extension icon to reopen it.
- Choose **中文** or **English** from the language menu.

### Solver modes

- **Fast** is the default. Switch to **Tree search** for deeper analysis using the observed turns and stock estimate, or **Policy model** for an instant recommendation.
- Click **Open full solver** to carry over the current round and display language. There you can compare the full set of moves or mark a just-traded card if you opened the overlay mid-round.