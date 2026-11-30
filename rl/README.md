# 波陶策略模型与训练记录

离线网页入口是根目录下的 `portau.html`，直接用浏览器打开就能算，不联网。界面里保留了蒙特卡洛模拟和树搜索，同时把离线训练好的策略模型直接打包进页面里用来参考或快速出招。不管哪种模式，都只用牌桌上公开可见的信息（桌面牌位、手牌及「刚换的」标记、自己当前分数、已知弃牌），不偷看暗牌。

## 网页与命令行怎么跑

网页右上角可以直接切「树搜索」或「策略模型」：
- **树搜索**：先给庄家手牌和剩余牌库抽样，再顺着玩家可见状态往后多看几步；搜索时会合并等价牌、按可赢样本上界剪枝并缓存重复终局，触及深度或计算上限后用默认策略把分支打完。
- **策略模型**：在本地直接做一次前向推理，秒出排序。

命令行默认加载 `release/counterfactual/portau.onnx`。目录里还留了上一版 `release/portau.onnx` 和旧的自博弈版 `release/selfplay/portau.onnx`，想对比哪个直接加 `--model` 指定就行。`hybrid.py` 会在模型打分之外再抽样暗牌跑终局模拟。

| 硬件 | 运行时包 | 命令行参数 |
|---|---|---|
| CPU | `onnxruntime` | `--backend cpu` |
| AMD Windows GPU | `onnxruntime-directml` | `--backend directml --device-id 1`（多显卡按实际索引调整） |
| NVIDIA | `onnxruntime-gpu` + 对应 CUDA / cuDNN | `--backend cuda` |
| NVIDIA Windows GPU | `onnxruntime-directml` | `--backend directml --device-id 0`（多显卡按实际索引调整） |

建议单独建一个 Python 虚拟环境装上面对应的运行时和 `numpy`，同一个环境里不要混装多个 ONNX Runtime 包。跑带搜索的 `hybrid.py` 还需要 `numba` 和 Node.js。

```powershell
python rl/infer.py rl/example_position.json --backend cpu
python rl/hybrid.py rl/example_position.json --backend cpu --samples 256
```

输入 JSON 的牌面数组按 A 到 K 排列（开头允许留一个 `0` 占位）：`0` 表示空位、`1` 表示普通牌、`2` 表示 Joker。手牌里 A 是 1，J/Q/K 是 11/12/13，Joker 是 14；本回合刚单换来的牌写成 `{"rank": 7, "fresh": true}`。

## 代码结构

- `portau_env.py`：把官网波陶规则重写成批量环境，`verify_rules.py` 用来逐回合核对 Python 和 JS 规则是否完全一致。
- `benchmark.cjs`：跑旧搜索生成训练样本或测胜率；采样时会顺带探索一部分胜率接近的备选走法。
- `train.py`：先模仿搜索/启发式策略冷启动，再上带合法动作掩码的 PPO 按终局胜负做优化（高探索版本主要盯终局输赢）。
- `league.py`：按局混入原版庄家和历史冻结模型当对手（新冻结模型只进后续对局），用 `verify_league.py` 检查庄家逻辑和可见信息边界。
- `head_to_head.py` / `evaluate.py`：前者在同样开局下交换先后手做模型对打，后者单独测打原版庄家的胜率。
- `export.py`：导出 ONNX、网页离线用的 JS 权重以及跨后端精度校验基准。

所有云端训练都在 Colab 上跑完。评测统一用相同的发牌种子做对照，胜率仅反映本项目模拟器下的表现。

## 树搜索与反事实改进复测

- 同一批 512 个开局拆成两组测：树搜索赢 416 局，原快速模式赢 415 局，两组胜负方向正好反着，所以网页默认还是留了速度更快的「快速」模式。
- 在 5 个双方都没撞上计算上限的残局里，开启剪枝后的候选排序和估值完全没变，计算量从 78,301 降到了 68,340，明细见 `release/tree-report.json`。
- `improve.py` 在 Colab 上从旧策略走到的局面出发，让每个合法动作共享同一套后续发牌和随机种子，直接看终局输赢相对旧策略的收益（输入依然只有玩家可见信息）。两轮一共覆盖了 240,608 和 577,973 个多分支局面。
- 第一轮在 48,000 个留出开局里赢了 35,609 局（旧模型 35,464 局）。第二轮跟第一轮打了 64,000 局，只多赢 67 局，差值置信区间包含 0，所以最后发布的是第一轮权重。日志和完整报告在 `release/counterfactual/`。
- 在 Colab CUDA 环境下进 `rl` 目录跑下面这条命令可以复现第一轮；导出的模型已在 NVIDIA CUDA、Windows CPU 和 AMD DirectML 上跑过推理一致性校验。

```bash
python improve.py --actor release/policy.json --out trained --envs 2048 --steps 120
```

策略改进方法参考 [Policy Improvement by Planning with Gumbel](https://openreview.net/forum?id=bERaNdoegnO)。

## 历史版本对比数据

- NVIDIA L4 上累计跑了约 1.405 亿步，另外喂了 3,000 局搜索模拟产出的 36,702 条公开局面决策。
- 第一组 20,000 局独立测试：蒸馏版赢 14,780 局，手写启发式赢 12,474 局。
- 交换先后手对打：自博弈版对蒸馏版 16,094 胜 / 14,526 负 / 1,380 平；对早期 PPO 24,000 局里赢了 13,623 局。
- 另一组 20,000 局打原版庄家：蒸馏版赢 14,844 局，自博弈版赢 14,798 局，因此网页默认还是以模拟搜索为主、策略模型做辅助。
- 在两组共 704 局复测里，用模型帮相近走法做决断赢了 583 局，纯搜索赢 571 局；但第二组单独看是 320 对 323，合并后的提升置信区间同样包含 0。

完整数据见 `release/report.json`。

算法实现参考 [CleanRL PPO](https://github.com/vwxyzjn/cleanrl/blob/master/cleanrl/ppo.py)、[NFSP](https://arxiv.org/abs/1603.01121) 与 [PSRO](https://arxiv.org/abs/1711.00832)。
