# 决赛作品收件箱

“声映红途，财启新程”红色与金融主题配音大赛 · 决赛作品暂存与处理仓库。

## 工作方式

1. 参赛队在提交页上传视频，前端按 32MB 切片存入 `inbox/<队伍编号>/part-001.mp4`、`part-002.mp4`…
2. 推送触发 `build-finals.yml`：
   - 按序拼接分片还原原始文件
   - ffprobe 探测，ffmpeg 两遍转码为 ≤88MB 的播放版
   - 播放版推送到媒体仓库 `gh-pages` 的 `assets/video/finals/<编号>.mp4`
   - 原始文件归档为该队伍的 Release 资源（`raw-<编号>`）
   - 清空 `inbox/<队伍编号>`
   - 回写 `peiyin-submissions/data/final-submissions.json` 的处理状态
3. 处理结果记录在 `build-report.json`

## 媒体仓库分配

| 队伍 | 媒体仓库 | 播放地址 |
|---|---|---|
| F01–F05 | peiyin-g-media | `https://caohua13.github.io/peiyin-g-media/assets/video/finals/F01.mp4` |
| F06–F10 | peiyin-g-media-2 | 同上，换仓库名 |
| F11–F15 | peiyin-g-media-3 | |
| F16–F20 | peiyin-g-media-4 | |

## 需要配置的 Secrets

| 名称 | 用途 |
|---|---|
| `MEDIA_PUSH_TOKEN` | 跨仓库推送播放版、归档原始文件、回写提交记录 |

## 手动触发

网页 Actions 页 → 「决赛作品拼接转码」→ Run workflow，或在本地：

```bash
PUSH_TOKEN=<token> node scripts/build.js
```