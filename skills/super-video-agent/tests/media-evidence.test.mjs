import test from 'node:test'
import assert from 'node:assert/strict'
import { coverage,highlights } from '../scripts/media-evidence.mjs'
const meta={sha256:'cut',duration:10,hasAudio:true}
const w={range:[0,10],method:'frames',heard:false,observation:'wide',fps:3}
const r={sha256:'cut',runtime:'CC',windows:[w]}
test('samples and signal scans never prove listening',()=>{
  assert.deepEqual(coverage(meta,r).jointWindowGaps,[[0,10]])
  const v={...w,method:'video_view',heard:true,range:[2,4]}
  assert.deepEqual(coverage(meta,{...r,windows:[w,v,v]}).listeningGaps,[[0,2],[4,10]])
  for(const bad of [{...w,heard:true},{...w,fps:0},{...w,range:[1,11]}])
    assert.throws(()=>coverage(meta,{...r,windows:[bad]}))
  assert.throws(()=>coverage({...meta,hasAudio:false},{...r,windows:[v]}))
  assert.throws(()=>coverage({...meta,sha256:'remix'},r))
})
test('confirmed highlights merge and preserve event clocks',()=>{
  const e={id:'a',start:2,end:6,at:4,status:'confirmed',evidence:'contact'}
  const out=highlights(meta,{...r,events:[{...e,id:'b',start:5,end:8,at:7},e,{...e,id:'c',start:0,status:'candidate'}]})
  assert.equal(out.duration,6)
  assert.deepEqual(out.clips[0].events.map(x=>x.outputTime),[2,5])
  assert.throws(()=>highlights(meta,{...r,events:[e,e]}))
  assert.throws(()=>highlights(meta,{...r,events:[{...e,at:6}]}))
})
