# Web SVGA SDK 新版本接入与行为变化说明

本文说明单文件“开场播放一次，随后循环播放后段”的新增能力，重点面向业务接入方、播放器封装维护者和自定义渲染器作者。

**版本范围**：自 `2.7.0` 起引入单文件“开场 + 循环”分段播放能力，并包含后续 `2.7.x` 版本的缺陷修复与构建优化。

## 1. 接入结论

现有 `Parser.load() → Player.mount() → Player.start()` 调用链可以继续使用。对于包含有效循环标记的文件，默认配置会自动播放开场，再循环后段。业务不需要拆分两个文件、监听开场结束或手工切换动画。

```ts
import { Parser, Player } from '@hagoss/svga-web-player'

async function createAnimation(canvas: HTMLCanvasElement, url: string) {
  const parser = new Parser()
  const video = await parser.load(url)
  const player = new Player(canvas)
  await player.mount(video)
  player.start()
  return { player, video, parser }
}
```

这段示例展示加载与播放；页面卸载时仍需管理资源所有权，见第 6 节。`mount()` 完成并不表示开场已解码或首帧已绘制。

### 自动模式的进入条件

以下条件必须同时满足。判断依据是配置的**最终值**，不是调用方是否显式传过参数。

| 条件 | 要求 |
| --- | --- |
| 文件 | 解析器识别到有效的分段元数据；循环起点大于 0 且小于文件总帧数 |
| 播放方向 | `playMode === PLAYER_PLAY_MODE.FORWARDS`，默认值 |
| 播放区间 | `startFrame === 0` 且 `endFrame === 0`，默认表示完整时间轴 |
| 业务循环起点 | `player.config.loopStartFrame === 0`，默认值 |
| 循环次数 | `loop === true`，或数值 `loop <= 0`；默认 `0` |

文件沿用原有完整时间轴。例如总共 40 帧、文件循环起点为 20，满足自动模式进入条件后，行为由 `PlayerConfig.sectionMode`（默认 `'auto'`）控制：

```text
文件帧号：                0 … 19 │ 20 … 39
sectionMode = 'auto'：   开场一次 │ 循环 → 20 … 39 → 20 … 39 → …（受 SVGAConfig 控制）
sectionMode = 'full'：   完整循环 → 0 … 39 → 0 … 39 → …（忽略 SVGAConfig）
sectionMode = 'loop-only'：      │ 直接从 20 开始循环（仅当前 Player）
```

无有效标记的普通文件继续使用原播放逻辑。只有有效标记、但不满足上述配置条件的文件，保留完整时间轴的显式播放行为；自动开场开关不覆盖业务指定的播放方式。

## 2. 新增接口与数据字段

### 2.1 `SVGAConfig.enableIntroAnimation`

从包根路径导出的全局配置，类型为 `boolean`，默认 `true`。它不属于 `PlayerConfigOptions` 或 `ParserConfigOptions`。

```ts
import { SVGAConfig } from '@hagoss/svga-web-player'

// 建议在应用初始化、首次开始播放之前应用服务端下发的开关。
function configureAnimation(enableIntro: boolean) {
  SVGAConfig.enableIntroAnimation = enableIntro
}
```

| 值 | 自动两段模式中的行为 | 适用场景 |
| --- | --- | --- |
| `true` | 当前 Player 的当前内容尚未完成开场时，先播放开场 | 头像框、勋章、座位装饰等长期循环动画 |
| `false` | 跳过开场，直接播放循环段，并记录开场已处理 | 全局降级、活动策略统一关闭开场 |

生效边界：

- 同一 SDK 模块实例中的 Player 共用该配置；页面打包了多份 SDK 时，不应假定它们共享同一个开关对象。
- 在自动播放的开始、恢复，以及从不可见恢复时读取。赋值不是立即中断当前播放的命令；正在播放的开场不会仅因赋值就同步切段。需要立即应用时，可先 `pause()`，再更新开关并 `resume()`。
- 已完成或已跳过开场的同一 Player、同一内容，重新打开开关不会补播开场。需要重新展示开场时，可调用 `player.resetIntro()`（见 2.3）或创建新 Player。
- 所有设备使用同一规则，不根据低端机等级额外关闭开场，也不增加播放实例数量上限。
- 普通文件、有限次数/倒序/显式区间等非自动模式，以及 `sectionMode: 'full'` / `'loop-only'`，不受此开关控制。

### 2.2 `PlayerConfig.sectionMode` 与 `SectionMode`

从包根路径导出类型 `SectionMode = 'auto' | 'full' | 'loop-only'`，`PlayerConfig.sectionMode` 默认为 `'auto'`（`setConfig()` 省略该项时同样重置为 `'auto'`）。用于在不影响其他实例和全局开关的前提下，按 Player 维度选择两段式资源的播放策略（仅在满足第 1 节自动模式进入条件时生效）：

```ts
import { Player, type SectionMode } from '@hagoss/svga-web-player'

function createPlayer(canvas: HTMLCanvasElement, sectionMode: SectionMode) {
  return new Player({
    container: canvas,
    sectionMode
  })
}
```

| 值 | 行为 | 适用场景 |
| --- | --- | --- |
| `'auto'`（默认） | 遵循默认两段逻辑：开场 `[0, cut)` 播放一次后无限循环 `[cut, total)`，跨过切点释放开场资源；受 `SVGAConfig.enableIntroAnimation` 控制 | 头像框、勋章、座位装饰等标准两段动画 |
| `'full'` | 无限循环完整时间轴 `[0, total)`，保留含末帧在内的完整帧间隔；忽略 `SVGAConfig.enableIntroAnimation`；跨过切点不释放开场资源 | 特权包裹等需要无限循环完整两段素材的场景 |
| `'loop-only'` | 仅当前 Player 实例跳过开场、不解码开场，直接循环 `[cut, total)`；不修改全局 `SVGAConfig.enableIntroAnimation` | 局部控件/低优先级展示位单独关闭开场 |

### 2.3 `player.resetIntro(): void`

`Player` 实例方法，用于在复用同一个 `Player` 时重置当前内容的开场完成状态，使下一次播放同一资源时重新播放开场（无需销毁并重建 `Player`）。

```ts
// 例如麦位重进、弹层再次打开或再次佩戴同资源时复用 Player
player.stop()
player.resetIntro()
player.start()
```

说明：
- 仅重置当前 `Player` 的开场完成与分段起始状态，不会修改 `SVGAConfig.enableIntroAnimation` 或影响共享同一 `Video` 的其他 `Player`。
- 在 `'auto'` 模式下，重置后下一次播放是否实际播开场仍受 `SVGAConfig.enableIntroAnimation` 控制；`'loop-only'` 模式下仍跳过开场。

### 2.4 `Video.loopStartFrame?: number`

文件声明的循环段起始帧，由解析器填充，使用原始时间轴的绝对帧号。业务通常不需要读取或修改。

**它与已有的 `PlayerConfigOptions.loopStartFrame` 是两个不同概念：**

| 字段 | 来源与用途 | 对自动模式的影响 |
| --- | --- | --- |
| `video.loopStartFrame` | 文件元数据，描述开场与循环的切点 | SDK 自动识别并使用 |
| `player.config.loopStartFrame` | 业务配置，控制旧播放逻辑的循环位置 | 非 0 时退出自动模式，业务配置优先 |

不要为了“启用新功能”把 `video.loopStartFrame` 复制到 Player 配置中；这会切回旧播放路径，失去自动模式的暂停恢复、可见性暂停和开场按阶段释放行为。也不要手工给普通 Video 添加此字段来伪造两段文件，自动模式还依赖解析器生成的内部数据。

### 2.5 其他新增或补充声明

| 接口 / 字段 | 语义 | 接入方需要做什么 |
| --- | --- | --- |
| `Video.sourceUrl?: string` | URL 加载路径记录的来源，用于同内容重新绑定判断 | 通常由解析器维护；直接解析二进制时不应假设自动存在 |
| `VideoSprite.frameOffset?: number` | `sprite.frames[0]` 对应的原文件绝对帧号；缺省按 0 处理 | 自定义绘制、逐帧分析必须减去偏移，见第 7 节 |
| `IRenderer.fork?(): IRenderer` | 返回可独立初始化、销毁的渲染器，用于该 Player 的开场 | 内置 Canvas/WebGL 已支持；自定义渲染器建议实现 |
| `Video.destroy?: () => void` | 在公共类型中声明可选释放入口，WASM 实体用于释放原生文档内存 | 仅最终资源所有者调用；可选调用不能替代所有图片的生命周期管理 |

`Video.sections` 是内部压缩源与分段描述，`WasmParser.parseSection()` 是内部补载入口；即使从类型或类上可见，也不作为业务接入 API。请保留解析器返回的原始 Video，不通过自行拼接、删除内部字段或 JSON 序列化来重建它。

本次没有新增业务侧 `playIntro()`、`onIntroEnd`、`onLoop` 或异步 `start()` 接口；复用 `Player` 重播同资源开场时，使用 `resetIntro()` 配合 `start()`。

## 3. 原有 Player 接口的行为变化

除明确说明外，下表的新增语义作用于**自动两段模式**。普通文件及显式播放仍沿用旧 Animator 的计时和循环语义。

| 接口 | 原有行为 / 保持不变的部分 | 自动两段模式中的行为 |
| --- | --- | --- |
| `mount(video, elements?)` | 异步绑定资源，不自动开始播放 | 循环资源先就绪；开场延迟到可见且请求播放时补载。同内容重新绑定保留开场完成状态和当前帧；开场未播完时保留已解析的开场，只重建其 renderer。重新绑定后仍需 `start()` / `resume()` |
| `start(): void` | 请求开始播放并清屏；旧路径按配置区间重新启动 | 首次从开场起点开始；暂停后再次调用保留进度。不是“强制重播开场”接口 |
| `resume(): void` | 旧路径重新启动 Animator，不是真正从暂停位置继续 | 保留当前帧及帧内计时进度，继续当前阶段 |
| `pause(): void` | 停止调度，保留当前画面 | 保留开场/循环位置与帧内进度；手动暂停后，重新进入视窗不会自行恢复 |
| `stop(): void` | 停止、清屏，`currentFrame` 设为 0 | 不清除开场完成状态；下次开始时，未完成开场则从 0 重播，已完成或跳过开场则从循环起点开始 |
| `clear(): void` | 只清除画布 | 不暂停、不重置开场状态；仍在播放时下一次绘制会重新显示画面 |
| `destroy(): void` | 销毁 Player，不再复用该实例 | 同时释放其开场、渲染器、帧缓存和可见性监听；不关闭其他 Player 可能仍使用的共享循环资源 |

`mount()` 也补充了通用资源处理：停止旧播放、清理旧渲染器和帧缓存、忽略已过期的异步绑定结果，图片加载失败时拒绝 Promise。只有更新的 `mount()` 或 `destroy()` 会让进行中的绑定过期；`stop()` 不会。未 `await` `player.mount(video)` 即调用 `player.start()` 时，无论当前需要补载开场还是直接进入循环段，都会安全等待 `mount()` 完成（渲染器就绪）后再启动播放。调用方应处理 `parser.load()` / `player.mount()` 的失败，而不是等待不存在的 Player `onError` 回调。

### 3.1 “同内容”与开场生命周期

以下任一条件成立，即认为重新 `mount()` 的是同内容：

1. 是同一个 Video 对象；
2. 前后 Video 的非空 `sourceUrl` 相同，且宽、高相同。

完成状态属于 **Player + 当前内容**，不是 URL 全局状态。多个 Player 共享一个 Video 时，各自决定是否播放开场。

| 操作情形 | 结果 |
| --- | --- |
| 开场播放到一半，`pause()` 后 `resume()` | 从暂停位置继续 |
| 开场播放到一半，`stop()` 后 `start()` | 从开场起点重播 |
| 已进入循环，`stop()` 后 `start()` | 从循环起点开始 |
| 已进入循环，`stop()` 与 `resetIntro()` 后 `start()` | 重置开场完成状态，重新从开场起点播放（`'auto'` 受全局开关控制） |
| 同内容重新 `mount()`，再 `resume()` | 保留当前帧和开场完成状态；重新绑定会清零帧内余量 |
| 改为不同内容，再 `start()` | 为新内容重新判断开场 |
| 新建 Player，绑定同一个 Video | 新 Player 独立播放开场，受全局开关限制 |

列表复用 Player 时，如果同 URL、同尺寸的资源内容发生替换，SDK 仍会认为是同内容。需要重播开场时可调用 `player.resetIntro()`，也可使用带版本的资源 URL 或销毁旧 Player 后创建新实例。先切到另一资源再切回，也会重新判断开场；SDK 没有跨资源的“已播过”历史集合。

### 3.2 可见性与时钟

| 配置 / 情形 | 普通或显式播放 | 自动两段模式 |
| --- | --- | --- |
| `isUseIntersectionObserver` 默认 `false` | 默认不检测视窗；设为 `true` 后，视窗外只跳过绘制，时钟继续 | 即使配置为 `false`，也自动检测；不可见时暂停时钟，首次开始等待可见 |
| `document.hidden` | 保留旧调度行为，不增加阶段恢复规则 | 页面隐藏暂停；页面重新可见后恢复此前仍请求播放的实例 |
| `isOpenNoExecutionDelay` | 继续使用旧 Worker 计时配置 | 使用 `requestAnimationFrame`，不启用该后台 Worker 计时路径 |

例如头像框滚出列表视窗后，未完成的开场停在当前位置；滚回后继续，用户不会因离屏计时而错过剩余开场。主动 `pause()` 的实例需要主动恢复。

容器检测依赖浏览器 `IntersectionObserver`；不支持时仍检测页面隐藏状态。这里的可见性是页面状态与容器视窗相交情况，不承诺识别遮挡、覆盖层或所有 CSS 隐藏方式。

### 3.3 帧号与事件回调

| 接口 | 约定 |
| --- | --- |
| `video.frames` | 原文件总帧数；分段裁剪后不改成循环段长度 |
| `player.totalFrames` | 沿用旧定义：最后一帧的索引，即 `video.frames - 1`，不是帧数 |
| `player.currentFrame` | 原文件绝对帧号；循环起点不重新编号为 0 |
| `onProcess: () => void` | 没有参数，通过 `currentFrame` 读取位置。自动模式首次绘制和帧变化会调用，恢复时可能再次报告当前帧 |
| `onStart` / `onResume` | 表示业务调用了开始/恢复方法；不表示开场解码完成、已可见或首帧已上屏 |
| `onPause` / `onResume` | 可见性自动暂停/恢复不会额外触发这两个业务方法回调 |
| `onEnd` | 不在开场切换或每次循环结束时触发；自动模式无限播放，不会自然结束 |

`onProcess` 或绘制抛出的异常按未捕获异常上报（`reportError`，不支持时异步抛出），不会被当作开场失败；与旧 Animator 一样，出错帧之后停止调度，`start()`、`resume()` 或可见性变化后从当前帧继续。

自动模式按 FPS 计算完整帧间隔，包括开场和循环的末帧。浏览器繁忙时仍可能跨过帧号，不能用 `onProcess` 充当保证每一帧都会触发的业务事件队列。

## 4. 原有配置与显式播放场景

### 4.1 有限次、倒序、指定区间

这些场景继续由业务配置控制，不自动把开场改为“只播一次”。

| 配置例子 | 行为 |
| --- | --- |
| `loop: false` 或 `loop: 1` | 按配置区间播放一次；默认区间包括开场和循环段 |
| `loop: 2` | 按旧逻辑重复配置区间；默认情况下开场也会重复 |
| 非 0 的 `startFrame` / `endFrame` | 播放指定绝对帧区间，保留旧区间边界与计时逻辑 |
| `playMode: PLAYER_PLAY_MODE.FALLBACKS` | 按旧逻辑倒序播放；枚举名沿用 `FALLBACKS` |
| 非 0 的业务 `loopStartFrame` | 由原 Animator 处理循环起点，文件标记不覆盖业务设置 |

带标记文件走显式路径时，只有起始帧早于文件切点、区间包含开场帧时才补载开场以恢复完整时间轴，此时不能承诺与自动循环模式相同的内存释放效果。起始帧不早于切点的区间（如下例）不补载开场。

仅播放循环段一次的例子：

```ts
import { Player, type Video } from '@hagoss/svga-web-player'

async function playLoopOnce(canvas: HTMLCanvasElement, video: Video) {
  const player = new Player({
    container: canvas,
    startFrame: video.loopStartFrame ?? 0,
    endFrame: video.frames - 1,
    loop: false
  })
  await player.mount(video)
  player.start()
  return player
}
```

### 4.2 `setConfig()` 仍不是局部合并

这是旧接口已有的行为：除 `container` 外，未传的大部分配置会恢复默认值，包括 `loop`、`sectionMode`、区间、方向和渲染器列表。因此 `setConfig({ isCacheFrames: true })` 可能清掉原有有限次数、自定义 `sectionMode` 或区间，继而让带标记资源回到默认自动模式。

保留当前设置时，先展开 `player.config`。改变播放方式或渲染器时，建议暂停、配置、重新绑定后开始，不把配置赋值当作立即切换播放的命令：

```ts
import type { Player, Video } from '@hagoss/svga-web-player'

async function enableFrameCache(player: Player, video: Video) {
  player.pause()
  player.setConfig({ ...player.config, isCacheFrames: true })
  await player.mount(video)
  player.resume()
}
```

`isCacheFrames` 默认仍为 `false`，开启会增加帧图像内存。它不是两段播放的必要条件，也不是本次优化要求业务开启的选项。`fillMode` 继续用于旧路径的播放结束；自动无限循环没有自然结束时的停留帧。

## 5. 常见业务场景

| 场景 | 接入方式与注意点 |
| --- | --- |
| 头像框、勋章、座位装饰 | 使用带标记文件与默认 Player 配置；继续 `load → mount → start` |
| 列表离屏后回来 | 让自动模式管理可见性；若业务主动暂停，回来后主动 `resume()` |
| 同一控件重新绑定同一资源 | 复用 Player，正常重新 `mount()` 并恢复；已完成的开场不会重播 |
| 复用 Player 重进麦位 / 再次佩戴同资源需重播开场 | 复用 Player，调用 `player.resetIntro()` 后再 `start()`，无需销毁重建 |
| 每次打开弹层都要展示开场 | 复用 Player 时调用 `player.resetIntro()` 后再 `start()`，或每次创建新 Player、关闭时销毁；可复用共享 Video |
| 需要无限循环完整两段素材（如特权包裹） | 配置 `sectionMode: 'full'`，无限循环 `[0, total)` 并保留含末帧完整帧间隔，忽略 `SVGAConfig.enableIntroAnimation` |
| 仅单个实例跳过开场、不影响全局 | 配置 `sectionMode: 'loop-only'`，不解码开场、直接循环 `[cut, total)`，不修改全局 `SVGAConfig` |
| 全局暂停开场效果 | 初始化时设置 `SVGAConfig.enableIntroAnimation = false`；无需替换资源 URL |
| 礼物、引导等一次性动画 | 显式 `loop: false`，保留完整时间轴播放和 `onEnd` 的完成语义 |
| 多个控件同时显示同一文件 | 通过 `assetManager` 共享循环资源，每个 Player 独立持有开场和播放状态 |
| 编辑预览、倒序、区间预览 | 使用原区间和方向参数；不要依赖自动开场释放或自动可见性暂停 |

若自动模式补载开场失败，会记录警告并转入循环，当前 Player 将开场记为已处理。显式播放路径的开场准备失败会记录警告，仍按业务指定的区间和次数播放，`onEnd` 照常触发，切点前的帧缺少开场图层。本次没有新增供业务监听的开场失败事件。

## 6. 共享资源与释放

`Player.destroy()` 负责该 Player 的资源，**不等于销毁传入的 Video**。多个 Player 共用一个 Video 时，循环图片与原生文档需要保留到最后一个使用者退出。

已有 `assetManager.preload(url, loadFn)` / `release(url)` 接口可继续使用；本次在最后一次 `release()` 和 `clear()` 时补充调用 `video.destroy?.()`，释放 WASM 原生文档。

```ts
import { assetManager, Parser, Player } from '@hagoss/svga-web-player'

const sharedParser = new Parser()

async function attachSharedAnimation(canvas: HTMLCanvasElement, url: string) {
  const player = new Player(canvas)
  try {
    // 每个使用者各调用一次 preload，命中缓存时也会增加引用计数。
    const video = await assetManager.preload(url, (u) => sharedParser.load(u))
    await player.mount(video)
    player.start()
  } catch (error) {
    player.destroy()
    assetManager.release(url)
    throw error
  }

  let disposed = false
  return {
    player,
    dispose() {
      if (disposed) return
      disposed = true
      player.destroy()
      assetManager.release(url)
    }
  }
}
```

该示例中的 `dispose()` 对应组件卸载，不要只调用 `clear()`。共享 Parser 的销毁应由应用统一管理，避免一个控件卸载时取消其他控件尚未完成的加载。

已有接口的关键约定：

- `assetManager.get()` 只读取缓存，不增加引用计数；不能代替每个使用者的 `preload()`。
- `assetManager.clear()` 强制清空全部资源，不能作为单个控件的卸载操作。
- 资源由 AssetManager 管理时，业务不要再直接关闭图片或调用该 Video 的 `destroy()`。
- 手动使用 `parser.load()`、不接入 AssetManager 时，最终所有者在所有 Player 退出后自行关闭自己持有的 `ImageBitmap`，并调用可选 `video.destroy?.()`。`Parser.destroy()` 处理解析会话，不替代已返回 Video 的释放。

## 7. 自定义渲染器与直接访问帧数据

普通业务只使用内置 Canvas/WebGL 时，无需改动。维护自定义 renderer 或直接遍历 `Video.sprites` 的封装，需要适配以下变化。

### 7.1 必须按 `frameOffset` 取帧

分段资源和透明前后缀会被裁剪。`video.frames` 仍是完整文件帧数，但 `video.sprites` / `video.images` 初始主要包含循环段所需资源，不再代表完整文件的已解码数据集合。

```ts
import type { VideoFrame, VideoSprite } from '@hagoss/svga-web-player'

function frameAt(sprite: VideoSprite, absoluteFrame: number): VideoFrame | undefined {
  return sprite.frames[absoluteFrame - (sprite.frameOffset ?? 0)]
}
```

调用方必须跳过返回 `undefined` 的图层。不能继续假设 `sprite.frames[currentFrame]` 有效，也不能用 `sprite.frames.length` 作为整部动画长度。传给 `IRenderer.drawFrame(frame)` 的帧号仍是原文件绝对帧号。

### 7.2 实现可选的 `fork()`

`fork()` 应返回一个**独立的新 renderer 实例**，不能返回 `this`。Player 会为它调用 `init()`，并在开场资源释放时调用 `destroy()`；循环 renderer 继续保留。

内置 `fork()` 用无参构造创建同一子类的新实例，无构造参数的 CanvasRenderer / WebGLRenderer 子类不必覆盖。带构造参数的子类需覆盖 `fork()`，在新实例中保留必要配置：

```ts
import { CanvasRenderer } from '@hagoss/svga-web-player'

class BusinessCanvasRenderer extends CanvasRenderer {
  constructor(private readonly theme: string) {
    super()
  }
  override fork(): BusinessCanvasRenderer {
    return new BusinessCanvasRenderer(this.theme)
  }
}
```

不同 Player 也应使用各自的 renderer 实例。renderer 应从 `init()` 的 options 读取 `replaceElements` / `dynamicElements`，不要从 `videoEntity` 读取：开场实体是独立解析的，不带业务设置的元素。内置 Canvas/WebGL 均按此实现，WebGL 此前只读 Video 上的元素，开场期间不显示替换图和动态元素，`mount()` 传入的 elements 也不生效。renderer 只释放自己持有的画布、纹理等资源，不擅自关闭传入的共享图片。

没有 `fork()` 的自定义 renderer 使用合并时间轴继续绘制，但仍需正确处理 `frameOffset`；开场资源会保留到重新绑定或销毁，不能获得内置 renderer 的开场结束即释放效果。

## 8. 性能优化的效果与边界

| 优化 | 对接入方的实际影响 |
| --- | --- |
| 循环段优先解析，按段选择 protobuf 数据 | 初始不构建完整开场帧对象和全部开场图片；普通调用链自动受益 |
| 资源排序与压缩偏移提示 | 导出文件包含相应提示时，可提前停止循环解压、按偏移补载开场；含矢量图层的开场同样按偏移读取。按偏移读取会对照循环段记录的图片键与图层数校验，不可用时回退顺序读取 |
| 分块解压与按段裁剪 | 循环段按 64 KiB、开场按 1 MiB 分块解压，跨块字段只拼接一次；只在选段首帧展开 KEEP 图形，其余 KEEP 帧沿用前一帧，与完整文件一致 |
| 每个 Player 独立补载开场 | 共享循环资源不共享“开场已播完”状态；关闭开场时可省去私有开场解码 |
| 自动模式进入循环后释放开场 | `sectionMode: 'auto'` 下内置 Canvas/WebGL 释放私有开场位图、图层、帧缓存及相应 renderer；`sectionMode: 'full'`、显式播放和无 `fork()` 的自定义 renderer 需保留开场资源，不适用该释放效果 |
| WASM 图片源释放 | 图片转交 JS 后释放 Rust 中的图片源字节；最终资源释放时清理 WASM 文档 |
| WebGL 图集共享修正 | 按位图对象身份与图片键判断共享，避免不同文件使用同名图片键时误用纹理 |

这些优化不要求业务开启帧缓存。它们也不表示只下载循环段：**Web 仍下载整个文件，并在 JS 内存中保留压缩源供开场补载**。首次按偏移补载校验通过后，只保留图层段之后的压缩尾部，例如 headframe 从 1,258,243 字节降到 604,358 字节。这仍与 Android 使用本地文件的内存成本不同。

由 Worker 解析的资源，开场也发回该 Parser 的 Worker 补载。该 Parser 已销毁时，由内部 Worker 接管，空闲 10 秒后释放。Worker 被关闭或不可用时，开场在主线程补载。WASM 资源与其循环段一致，在主线程补载。

桌面 Node 上的同步解析耗时（解压、裁剪、protobuf 与帧对象，不含图片解码）：headframe 循环段 6.2 ms、开场 7.0 ms，原整份解析 7.5 ms；矢量较多的 shape-path-undefined 循环段 19.0 ms、开场 17.8 ms，原整份解析 23.4 ms。移动端更慢，WASM 路径未测。

没有新增播放并发上限。Web 原有解析队列和单资源图片解码并发配置继续保留；解析任务并发限制与同时播放多少个 Player 是两回事。开场补载使用独立的全局队列，不与下载共用名额，并发上限随 `globalConcurrencyLimit` / `Parser.setGlobalConcurrencyLimit()` 一起设置。排队期间已停止、重新绑定或销毁的 Player 不再解析开场。

### 与 Android 及 Web 旧能力的区别

- Web 的 `loop` 支持布尔值；业务 `loopStartFrame`、`totalFrames` 末帧索引、无参数 `onProcess` 均沿用 Web 定义。
- 只有自动模式具备本次新增的真实暂停恢复与不可见暂停。不能把 Android 的所有生命周期规则推广到 Web 旧播放路径。
- Web 本次没有新增音频播放或 track matte 支持。Canvas 的 `clipPath`、矢量 KEEP 沿用已有能力；不能把 Android 的音频/遮罩能力作为 Web 已支持的能力。
- 默认 renderer 仍只有 Canvas。WebGL 需显式配置；WebGPU 当前仍未实现，不是本次可用的新能力。

## 9. 构建、部署与验证范围

本次增加了 WASM 导出能力。维护 SDK 时应执行完整 `pnpm build`，同时更新同一次构建生成的 JS、Worker、WASM 及动态导入的分块文件，不能仅替换主 JS 或混用旧 WASM。只执行 `build:core` 不会重新编译 Rust。

使用 Vite 的应用继续遵循既有集成要求：在 `optimizeDeps.exclude` 中配置 `@hagoss/svga-web-player`，变更后使用 `--force` 重启。Worker 执行通道失败时降级主线程的规则、显式 `parserStrategy: 'wasm'` 的严格失败语义保持不变，详见 [ADR 0001](adr/0001-fallback-from-worker-to-main-thread-js.md)。

本功能此前验证包括 73 项单测，以及桌面 Chrome 中 JS 主线程、真实 Worker、真实 WASM 各自配合 Canvas/WebGL 的逐帧对照。指定素材 `headframe_loop_00000.svga` 实际为 40 帧、10 fps、切点 20 的完整文件，名字包含 `loop` 不代表只含循环段。该素材共 240 帧对照一致，且验证了开场到循环、暂停恢复、全局开关和开场资源释放。

该素材循环常驻位图字节从完整基准的 10,664,100 降至 5,202,000，约减少 51.2%；这不是进程内存、首帧耗时或所有素材的统一收益。WebGL 验证使用桌面 SwiftShader；移动端 GPU、Safari/iOS 和 Android WebView 真机仍需单独验收。该素材不含音频、矢量或遮罩，不能扩展为这些能力的真机验证结论。

后续修复把单测增至 92 项，并在桌面 Chromium 中复核：JS 主线程、真实 Worker、Worker 所属 Parser 销毁后的接管三条路径，在 Canvas/WebGL 下与完整解码 40 帧逐像素一致；从压缩尾部再次补载的结果一致；WebGL 开场显示替换元素；自动模式首帧回调异常只上报一次，开场照常播放。WASM 路径因本地缺少 Rust 工具链未复测。

复现入口：

```sh
pnpm build
pnpm test
pnpm exec vite --config __test__/sections.vite.config.ts
```

启动后打开 `/__test__/sections-browser.html?resource=/headframe_loop_00000.svga`。验证源码见 [浏览器验证](../__test__/sections-browser.ts)、[Player 生命周期测试](../__test__/section-player.test.ts) 和 [分段协议测试](../__test__/sections.test.ts)。

## 10. 实现索引

- [公开导出](../src/index.ts)、[全局开关](../src/config.ts)、[接口类型](../src/types.ts)
- [Player 生命周期与自动模式](../src/player/index.ts)、[开场补载与释放](../src/player/section-assets.ts)、[开场 Worker 路由](../src/parser.ts)
- [分段元数据与帧裁剪](../src/parser/sections.ts)、[共享资源管理](../src/asset-manager.ts)
