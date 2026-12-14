// Review coverage is a declaration by the reviewer. A matching hash only proves file identity.
import { createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function inspect(file) {
  if (!isAbsolute(file)) throw Error('Use an absolute media path')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  const info = JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries',
    'format=duration:stream=codec_type,avg_frame_rate','-of','json',file],{encoding:'utf8'}))
  const video = info.streams.find(s=>s.codec_type==='video')
  const duration = Number(info.format.duration)
  if (!video || !Number.isFinite(duration) || duration<=0) throw Error('Expected a timed video')
  return {sha256:hash.digest('hex'),duration,sourceRate:video.avg_frame_rate,
    hasAudio:info.streams.some(s=>s.codec_type==='audio')}
}

function validRange(pair,duration) {
  if(!Array.isArray(pair)||pair.length!==2||!pair.every(Number.isFinite)||
     pair[0]<0||pair[1]<=pair[0]||pair[1]>duration) throw Error('Invalid [start,end) seconds')
}
function gaps(ranges,duration) {
  let t=0
  const out=[]
  for(const [start,end] of ranges.sort((a,b)=>a[0]-b[0])){
    if(start>t) out.push([t,start])
    t=Math.max(end,t)
  }
  if(t<duration) out.push([t,duration])
  return out
}
export function coverage(meta,record) {
  if(meta.sha256!==record.sha256) throw Error('Review belongs to a different cut')
  if(!record.runtime?.trim()||!Array.isArray(record.windows)) throw Error('Missing runtime or windows')
  const picture=[],heard=[],joint=[]
  for(const w of record.windows) {
    validRange(w.range,meta.duration)
    if(!['frames','video_view','audio','signal'].includes(w.method)||!w.observation?.trim())
      throw Error('Missing method or observation')
    const visual=['frames','video_view'].includes(w.method)
    if(visual){
      if(!(w.fps==='unknown'||(Number.isFinite(w.fps)&&w.fps>0))) throw Error('Enter sample fps or unknown')
      picture.push(w.range)
    }
    if(typeof w.heard!=='boolean') throw Error('Record actual listening')
    if(w.heard){
      if(!meta.hasAudio||!['audio','video_view'].includes(w.method)) throw Error('Unsupported listening claim')
      heard.push(w.range)
      if(w.method==='video_view') joint.push(w.range)
    }
  }
  return {sha256:meta.sha256, reviewedWindows:record.windows.length,
    pictureWindowGaps:gaps(picture,meta.duration),
    listeningGaps:meta.hasAudio?gaps(heard,meta.duration):null,
    jointWindowGaps:meta.hasAudio?gaps(joint,meta.duration):null,
    jointWindows:joint, sampleWarning:'Window coverage does not imply every frame was reviewed.'}
}
// Preserve one source anchor per event even when neighboring highlights share a clip.
export function highlights(meta,record) {
  if(record.sha256!==meta.sha256||!Array.isArray(record.events)) throw Error('Check source digest and events')
  const seen=new Set(), clips=[]
  for(const e of [...record.events].sort((a,b)=>a.start-b.start)){
    validRange([e.start,e.end],meta.duration)
    if(!e.id?.trim()||seen.has(e.id)||!Number.isFinite(e.at)||e.at<e.start||e.at>=e.end||
       !['confirmed','candidate','rejected'].includes(e.status)) throw Error('Invalid event')
    seen.add(e.id)
    if(e.status!=='confirmed') continue
    if(!e.evidence?.trim()) throw Error('Confirmed events need evidence')
    let clip=clips.at(-1)
    if(!clip||clip.end<e.start) clips.push(clip={start:e.start,end:e.end,events:[]})
    clip.end=Math.max(clip.end,e.end)
    clip.events.push({id:e.id,sourceTime:e.at})
  }
  let cursor=0
  for(const clip of clips){
    clip.outputStart=cursor
    for(const e of clip.events)e.outputTime=cursor+(e.sourceTime-clip.start)
    cursor+=clip.end-clip.start
  }
  return {sha256:meta.sha256,clips,duration:cursor}
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [mode,file,report]=process.argv.slice(2)
  if(!['init','check','cuts'].includes(mode)||!file||!report||!isAbsolute(report))
    throw Error('media-evidence.mjs init|check|cuts /absolute/video /absolute/record.json')
  const meta=await inspect(file)
  if(mode==='init')writeFileSync(report,JSON.stringify({...meta,runtime:'',windows:[],events:[]},null,2)+'\n',{flag:'wx'})
  else console.log(JSON.stringify((mode==='cuts'?highlights:coverage)(meta,JSON.parse(readFileSync(report,'utf8'))),null,2))
}
