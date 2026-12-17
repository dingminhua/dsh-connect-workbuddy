/**
 * `workbuddy-draw-video` 运行时 skill 的正文（去重压缩版）。
 *
 * 旧版完整 description 与十二个参数说明保留在 `video-tool.ts`；未开启
 * `runtimeSkillGuides`、skills 服务缺席或注册失败时工具保留完整 description。
 * 开启能力开关后这里合并两处重复的模式、参数与限制说明，保留全部规范性规则。
 *
 * @module dsh-connect-workbuddy/video-guide
 */

export const WORKBUDDY_VIDEO_SKILL_GUIDE = `用当前账号的 WorkBuddy 生成短视频（异步任务：提交→轮询→下载到本地，几十秒到几分钟；每次真实扣积分，单价随区域与模型不同，以返回 credit 为准；不要为试错连续调用）。

模式：不给素材是文生视频（text-to-video 模型）；给视觉素材是图生视频（image-to-video 模型），分两种：
- 首尾帧模式：image 首帧、last_image 尾帧，视频从首帧动起来；首帧只支持一张图，多张直接报错（不会静默改走文生视频）；last_image 形态同 image，模型声明 lastFrameRequiresFirstFrame 时必须同时给 image。
- 参考模式：reference_images（角色/场景/道具图，多张锁外观）、reference_videos（动作/运镜/结构参考）、reference_audios（音色等声音参考）；画面由 prompt 决定，prompt 里按所选模型写法指代参考图。
两种模式能否同用、每类数量上限以模型目录声明为准（如 maxReferenceImages、framesExclusiveWithReferenceMaterials），不合声明直接报错、不发请求。

只有 prompt、image、last_image、reference_images、reference_videos、reference_audios、model、seconds、resolution、aspect_ratio、negative_prompt、enable_audio 十二个参数；没有 size / ratio / n / return_base64 / quality / style，塞进来直接报错。可选参数要么不填、要么类型正确；填错类型 INVALID_ARGS 且不发请求，不会静默丢参数或切换模式。国内区与国际区都可用，模型取自该区产品配置里带 video tag 的条目。

- prompt：中英文均可，≤2500 字符；写清主体、动作、风格、镜头。
- image / last_image / reference_images：可选；接受本地绝对路径、file:// URL、http(s) URL、data URL 或裸 base64；上限 8 MB/张，不做缩放或格式转换；单元素字符串数组与字符串等价。首帧只支持一张图；reference_images 的张数上限与能否同首尾帧同用见模型目录声明。
- reference_videos：http(s) URL 原样传；本地路径或 file:// 读成 data URL（.mp4 / .mov / .webm / .mkv）。reference_audios 同理，支持 .mp3 / .wav / .m4a / .aac / .ogg。
- model：可选；默认留空，才走「卡片上按模式钉住的模型 → 该区目录第一个匹配 tag 的模型」；不要凭印象猜 id，填了不存在或 tag 组没有会直接报错并列出可用 id。
- seconds：可选，不填用模型默认（通常 5s）；目录给 videoGeneration.minSeconds..maxSeconds 时越界直接报错、不静默夹取；没给区间交给上游判断，被拒错误会带支持范围，改完可立刻重试（不计失败冷却）。
- resolution：可选，如 720P / 1080P（大小写不敏感，按目录拼写发），不填用模型默认；目录给 videoGeneration.resolutions 时不在列内回落到默认并告警；没给清单则原样透传交上游判断（与 seconds 同判据）。
- aspect_ratio：可选；文生视频 16:9 / 9:16 / 1:1，不填默认 16:9；参考模式按目录 aspectRatios（没给目录时同文生视频），不填用模型默认；首尾帧模式由输入图决定比例，传了会被忽略。
- negative_prompt：可选，不希望出现的元素，≤2500 字符。enable_audio：可选，是否生成带声音的视频，默认 true。
时长用 seconds、横竖用 aspect_ratio、清晰度用 resolution；用户提这类要求时改对应参数，不要只在 prompt 里写「横版」「竖版」。

返回：本地 .mp4 文件路径（file:// URL），由宿主/客户端打开或下载。`
