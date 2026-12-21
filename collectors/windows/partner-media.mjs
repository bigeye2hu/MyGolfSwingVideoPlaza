import { channelById, readPartnerJobs, readPartnerJob } from './partner-channels.mjs'

function validated(row) {
  if (!channelById(row.channelId) || channelById(row.channelId).url !== row.channelUrl ||
      row.eligible !== true || row.state !== 'awaiting_doremitech' ||
      !/^[A-Za-z0-9_-]{11}$/.test(row.id) ||
      row.url !== 'https://www.youtube.com/watch?v=' + row.id ||
      !['videos', 'shorts'].includes(row.kind) || !['new', 'manual','catalog'].includes(row.selection))
    throw Error('合作视频任务缺少有效的频道、作品或授权记录')
  return row
}

export function partnerMediaJobs(home, rows = readPartnerJobs(home)) {
  const index = new Map()
  for (const row of rows) {
    if (index.has(row.id)) throw Error('合作频道任务存在重复或冲突的来源 ID')
    index.set(row.id, validated(row))
  }
  return index
}

export function partnerMediaJob(home, videoId) {
  const row = readPartnerJob(home, videoId)
  return row ? validated(row) : null
}
