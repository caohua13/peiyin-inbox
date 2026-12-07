#!/usr/bin/env node
/**
 * build.js —— 决赛作品拼接 + 转码 + 分发
 *
 * 在 GitHub Actions（ubuntu-latest）中运行，也可本地运行。
 * 输入：inbox/<队伍编号>/part-*.mp4
 * 输出：
 *   - 播放版（≤88MB）推送到媒体仓库 gh-pages 的 assets/video/finals/<编号>.mp4
 *   - 原始文件作为 Release 资源归档在 peiyin-inbox
 *   - 更新 peiyin-submissions/data/final-submissions.json 的状态
 *   - 清空 inbox/<队伍编号>
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

const OWNER = process.env.REPO_OWNER || 'caohua13';
const INBOX_REPO = 'peiyin-inbox';
const SUB_REPO = 'peiyin-submissions';
const TOKEN = process.env.PUSH_TOKEN || process.env.GITHUB_TOKEN || '';

const TARGET_MB = 70;
const MAX_HEIGHT = 1080;
const MAX_HEIGHT_FALLBACK = 720;
const AUDIO_KBPS = 192;

/* 队伍 → 媒体仓库映射（每个仓 5 支队伍 ≈ 450MB，远低于 Pages 1GB 上限） */
const MEDIA_REPOS = ['peiyin-g-media', 'peiyin-g-media-2', 'peiyin-g-media-3', 'peiyin-g-media-4'];
function mediaRepoFor(code) {
  const n = parseInt(String(code).replace(/\D/g, ''), 10) || 1;
  return MEDIA_REPOS[Math.floor((n - 1) / 5) % MEDIA_REPOS.length];
}

const sh = (cmd, opts) => execSync(cmd, Object.assign({ stdio: 'inherit', encoding: 'utf8' }, opts || {}));
const shq = (cmd, opts) => execSync(cmd, Object.assign({ encoding: 'utf8' }, opts || {})).trim();

/* ---------- GitHub API ---------- */
const https = require('node:https');

function api(method, repo, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = https.request({
      method,
      hostname: 'api.github.com',
      path: `/repos/${OWNER}/${repo}${apiPath}`,
      headers: Object.assign({
        Authorization: 'Bearer ' + TOKEN,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'finals-builder',
        'X-GitHub-Api-Version': '2022-11-28'
      }, payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
      timeout: 120000
    }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { json = { raw: text }; }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
        else if (res.statusCode === 404) resolve(null);
        else reject(new Error(`${method} ${repo}${apiPath} → ${res.statusCode} ${text.slice(0, 200)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('API 超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/* ---------- ffmpeg 工具 ---------- */
function probe(file) {
  const raw = shq(`ffprobe -v quiet -print_format json -show_format -show_streams "${file}"`);
  const j = JSON.parse(raw);
  const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
  const a = (j.streams || []).find(s => s.codec_type === 'audio');
  return {
    duration: parseFloat(j.format.duration) || 0,
    width: v.width || 0,
    height: v.height || 0,
    hasAudio: !!a,
    videoCodec: v.codec_name || '',
    sizeBytes: parseInt(j.format.size, 10) || 0
  };
}

function transcode(src, dst, info) {
  const duration = Math.max(1, info.duration);
  const totalBits = TARGET_MB * 1024 * 1024 * 8 * 0.97;
  const audioBits = (info.hasAudio ? AUDIO_KBPS : 0) * 1000 * duration;
  let vKbps = Math.floor((totalBits - audioBits) / duration / 1000);
  if (!isFinite(vKbps) || vKbps < 400) vKbps = 400;

  const scale = `scale=-2:'min(${MAX_HEIGHT},ih)'`;
  const passLog = path.join(os.tmpdir(), 'ffmpeg2pass-' + Date.now());

  console.log(`    目标码率 ${vKbps} kbps（时长 ${duration.toFixed(1)}s）`);

  const common = `-c:v libx264 -preset medium -b:v ${vKbps}k -maxrate ${Math.round(vKbps * 1.35)}k -bufsize ${vKbps * 2}k -pix_fmt yuv420p -vf "${scale}"`;

  sh(`ffmpeg -y -hide_banner -loglevel warning -i "${src}" ${common} -pass 1 -passlogfile "${passLog}" -an -f mp4 ${os.tmpdir()}/null.mp4`);
  const audioArgs = info.hasAudio ? `-c:a aac -b:a ${AUDIO_KBPS}k -ac 2` : '-an';
  sh(`ffmpeg -y -hide_banner -loglevel warning -i "${src}" ${common} -pass 2 -passlogfile "${passLog}" ${audioArgs} -movflags +faststart "${dst}"`);

  try { fs.unlinkSync(`${passLog}-0.log`); } catch (e) { }
  try { fs.unlinkSync(`${passLog}-0.log.mbtree`); } catch (e) { }

  let out = probe(dst);
  let mb = out.sizeBytes / 1048576;
  console.log(`    第一轮结果 ${mb.toFixed(1)} MB / ${out.width}×${out.height}`);

  // 超限则降到 720p 再来一次
  if (mb > TARGET_MB + 1) {
    console.log('    超过目标大小，降级到 720p 重试');
    const vKbps2 = Math.max(400, Math.floor(vKbps * 0.75));
    const scale2 = `scale=-2:'min(${MAX_HEIGHT_FALLBACK},ih)'`;
    const c2 = `-c:v libx264 -preset medium -b:v ${vKbps2}k -maxrate ${Math.round(vKbps2 * 1.3)}k -bufsize ${vKbps2 * 2}k -pix_fmt yuv420p -vf "${scale2}"`;
    sh(`ffmpeg -y -hide_banner -loglevel warning -i "${src}" ${c2} -pass 1 -passlogfile "${passLog}b" -an -f mp4 ${os.tmpdir()}/null2.mp4`);
    sh(`ffmpeg -y -hide_banner -loglevel warning -i "${src}" ${c2} -pass 2 -passlogfile "${passLog}b" ${audioArgs} -movflags +faststart "${dst}"`);
    try { fs.unlinkSync(`${passLog}b-0.log`); } catch (e) { }
    out = probe(dst);
    mb = out.sizeBytes / 1048576;
    console.log(`    降级结果 ${mb.toFixed(1)} MB / ${out.width}×${out.height}`);
  }
  return out;
}

/* ---------- 推送到媒体仓库 ---------- */
function pushToMedia(repo, code, localFile) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const auth = `x-access-token:${TOKEN}`;
  const url = `https://${auth}@github.com/${OWNER}/${repo}.git`;
  try {
    sh(`git clone --depth 1 --filter=blob:none --sparse -b gh-pages "${url}" "${work}/repo"`, { stdio: 'pipe' });
    sh(`git -C "${work}/repo" sparse-checkout set assets/video/finals`, { stdio: 'pipe' });
    fs.mkdirSync(path.join(work, 'repo', 'assets', 'video', 'finals'), { recursive: true });
    fs.copyFileSync(localFile, path.join(work, 'repo', 'assets', 'video', 'finals', `${code}.mp4`));
    sh(`git -C "${work}/repo" add -f assets/video/finals/${code}.mp4`, { stdio: 'pipe' });
    sh(`git -C "${work}/repo" -c user.name="finals-bot" -c user.email="bot@users.noreply.github.com" commit -m "finals: ${code}"`, { stdio: 'pipe' });
    sh(`git -C "${work}/repo" push origin gh-pages`, { stdio: 'pipe' });
    return true;
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { }
  }
}

/* ---------- 归档原始文件到 Release ---------- */
async function archiveOriginal(code, file, fileName) {
  const TAG = 'raw-' + code;
  let release = await api('GET', INBOX_REPO, `/releases/tags/${TAG}`);
  if (!release) {
    const mainRef = await api('GET', INBOX_REPO, '/git/ref/heads/main');
    release = await api('POST', INBOX_REPO, '/releases', {
      tag_name: TAG,
      target_commitish: mainRef.object.sha,
      name: `${code} 原始文件`,
      body: `决赛原始投稿文件：${fileName}`,
      draft: false,
      prerelease: true
    });
  }
  const existing = (release.assets || []).find(a => a.name === fileName);
  if (existing) {
    // 重新提交（覆盖上一版）：先删同名旧归档，保证留下的永远是最新原始文件
    await api('DELETE', INBOX_REPO, `/releases/assets/${existing.id}`);
    console.log(`  · 重新提交：已移除旧归档 ${fileName}（asset ${existing.id}）`);
    release = await api('GET', INBOX_REPO, `/releases/tags/${TAG}`) || release;
  }

  const buf = fs.readFileSync(file);
  const uploadUrl = `https://uploads.github.com/repos/${OWNER}/${INBOX_REPO}/releases/${release.id}/assets?name=${encodeURIComponent(fileName)}`;
  await new Promise((resolve, reject) => {
    const u = new URL(uploadUrl);
    const req = https.request({
      method: 'POST',
      hostname: u.hostname,
      path: u.pathname + u.search,
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'video/mp4',
        'Content-Length': buf.length,
        'User-Agent': 'finals-builder'
      },
      timeout: 600000
    }, res => {
      let text = '';
      res.on('data', d => text += d);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(JSON.parse(text));
        else reject(new Error('上传原始文件失败 ' + res.statusCode + ' ' + text.slice(0, 200)));
      });
    });
    req.on('timeout', () => req.destroy(new Error('上传超时')));
    req.on('error', reject);
    req.write(buf);
    req.end();
  });
  return `https://github.com/${OWNER}/${INBOX_REPO}/releases/download/${TAG}/${encodeURIComponent(fileName)}`;
}

/* ---------- 主流程 ---------- */
(async () => {
  const inboxRoot = path.join(process.cwd(), 'inbox');
  if (!fs.existsSync(inboxRoot)) { console.log('没有 inbox 目录，退出'); return; }

  const teams = fs.readdirSync(inboxRoot).filter(d => {
    const p = path.join(inboxRoot, d);
    return fs.statSync(p).isDirectory() && fs.readdirSync(p).some(f => f.startsWith('part-'));
  }).sort();

  if (!teams.length) { console.log('收件箱为空，退出'); return; }
  console.log(`待处理 ${teams.length} 支队伍: ${teams.join(', ')}\n`);

  const results = [];

  for (const code of teams) {
    const dir = path.join(inboxRoot, code);
    console.log(`━━━ ${code} ━━━`);
    try {
      const parts = fs.readdirSync(dir).filter(f => /^part-\d+\.\w+$/.test(f)).sort();
      console.log(`  ${parts.length} 个分片`);

      const ext = (parts[0].split('.').pop() || 'mp4');
      const original = path.join(os.tmpdir(), `${code}-original.${ext}`);
      const out = path.join(os.tmpdir(), `${code}.mp4`);

      // 1. 拼接（字节级切分，直接拼接即可还原）
      const fd = fs.openSync(original, 'w');
      for (const p of parts) {
        const buf = fs.readFileSync(path.join(dir, p));
        fs.writeSync(fd, buf);
      }
      fs.closeSync(fd);
      const mergedMB = fs.statSync(original).size / 1048576;
      console.log(`  拼接完成 ${mergedMB.toFixed(1)} MB`);

      // 2. 探测
      const info = probe(original);
      console.log(`  原始 ${info.width}×${info.height} ${info.videoCodec} ${info.duration.toFixed(1)}s 音频:${info.hasAudio ? '有' : '无'}`);

      // 3. 转码
      console.log('  转码中…');
      const outInfo = transcode(original, out, info);
      const outMB = outInfo.sizeBytes / 1048576;

      // 4. 推送播放版
      const repo = mediaRepoFor(code);
      console.log(`  推送到 ${repo} …`);
      pushToMedia(repo, code, out);
      const playbackUrl = `https://${OWNER}.github.io/${repo}/assets/video/finals/${code}.mp4`;
      console.log(`  ✓ 播放地址 ${playbackUrl}`);

      // 5. 归档原始文件
      let originalUrl = null;
      try {
        console.log('  归档原始文件…');
        originalUrl = await archiveOriginal(code, original, path.basename(original));
        console.log(`  ✓ 原始文件 ${originalUrl}`);
      } catch (e) {
        console.log('  ! 原始文件归档失败（不影响播放）: ' + e.message);
      }

      // 6. 清空分片
      fs.rmSync(dir, { recursive: true, force: true });
      console.log('  ✓ 已清空分片');

      results.push({
        code,
        ok: true,
        playbackUrl,
        originalUrl,
        originalMB: +mergedMB.toFixed(1),
        playbackMB: +outMB.toFixed(1),
        width: outInfo.width,
        height: outInfo.height,
        durationSec: Math.round(outInfo.duration),
        srcWidth: info.width,
        srcHeight: info.height
      });

      try { fs.unlinkSync(original); } catch (e) { }
      try { fs.unlinkSync(out); } catch (e) { }
    } catch (e) {
      console.error(`  ✗ ${code} 失败: ${e.message}`);
      results.push({ code, ok: false, error: e.message });
    }
    console.log('');
  }

  // 7. 汇总写入状态文件（由 workflow 提交；同时更新提交流程）
  const report = { builtAt: new Date().toISOString(), items: results };
  fs.writeFileSync(path.join(process.cwd(), 'build-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('✓ 已写出 build-report.json');

  const ok = results.filter(r => r.ok);
  console.log(`\n完成：成功 ${ok.length} / ${results.length}`);

  // 8. 更新 peiyin-submissions 的提交记录
  if (ok.length) {
    try {
      const cur = await api('GET', SUB_REPO, '/contents/data/final-submissions.json?ref=main');
      if (cur) {
        const doc = JSON.parse(Buffer.from(cur.content.replace(/\s/g, ''), 'base64').toString());
        doc.items = doc.items || {};

        /* 提交页可能在写记录时遇到冲突而丢记录（分片与转码却都成功了）。
           这里做兜底：记录不存在就按队伍表补建一条，避免作品永远显示"未提交"。 */
        let teamMap = {};
        try {
          const tm = await api('GET', SUB_REPO, '/contents/finals/data/teams.json?ref=main');
          if (tm) {
            const tj = JSON.parse(Buffer.from(tm.content.replace(/\s/g, ''), 'base64').toString());
            for (const t of (tj.teams || tj)) if (t.finalCode) teamMap[String(t.finalCode).trim()] = t;
          }
        } catch (e) { console.log('! 队伍表读取失败: ' + e.message); }

        /* 提交页在提交前会把整份表单存到 finals/pending/<编号>.json，
           所以即使正式记录写丢，填写内容也还在——先从这里恢复。 */
        async function readPending(code) {
          try {
            const f = await api('GET', SUB_REPO, '/contents/finals/pending/' + code + '.json?ref=main');
            if (!f || !f.content) return null;
            return JSON.parse(Buffer.from(f.content.replace(/\s/g, ''), 'base64').toString());
          } catch (e) { return null; }
        }

        let changed = 0;
        for (const r of ok) {
          let item = doc.items[r.code];
          if (!item) {
            const t = teamMap[r.code] || {};
            const pend = await readPending(r.code);
            if (pend) {
              item = doc.items[r.code] = Object.assign({}, pend, {
                video: Object.assign({}, pend.video || {}, {}),
                repaired: true,
                repairNote: '正式提交记录写入失败，已用提交页保存的表单内容自动补建'
              });
              console.log('! ' + r.code + ' 提交记录缺失，已用兜底表单补建（作品名：' + ((pend.work && pend.work.name) || '—') + '）');
            } else {
              item = doc.items[r.code] = {
                finalCode: r.code,
                team: t.team || r.code,
                submitCount: 1,
                submittedAt: report.builtAt || new Date().toISOString(),
                work: { name: '', intro: '', createIdea: '', dubForm: '' },
                members: [],
                video: {},
                repaired: true,
                repairNote: '提交记录缺失，转码完成后自动补建（请队伍补交作品简介与创作思路）'
              };
              console.log('! ' + r.code + ' 提交记录缺失且无兜底表单，已按队伍表补建空壳');
            }
          }
          if (!item.video) item.video = {};
          item.video.status = 'ready';
          item.video.playbackUrl = r.playbackUrl;
          item.video.originalUrl = r.originalUrl || null;
          item.video.playbackMB = r.playbackMB;
          item.video.width = r.width;
          item.video.height = r.height;
          item.video.builtAt = report.builtAt;
          changed++;
        }
        if (changed) {
          await api('PUT', SUB_REPO, '/contents/data/final-submissions.json', {
            message: `build: 转码完成 ${ok.map(r => r.code).join(' ')}`,
            content: Buffer.from(JSON.stringify(doc, null, 1)).toString('base64'),
            sha: cur.sha,
            branch: 'main'
          });
          console.log(`✓ 已更新 ${changed} 条提交记录为 ready`);
        }
      }
    } catch (e) {
      console.log('! 更新提交记录失败: ' + e.message);
    }
  }

  if (results.some(r => !r.ok)) process.exit(1);
})();