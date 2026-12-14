import test from 'node:test'
import assert from 'node:assert/strict'
import * as T from 'three'
import {settledParts} from '../scripts/lib/assembly-instances.mjs'
test('instance prefix preserves IDs, bounds and reversible seeks',()=>{
  const geometry=new T.BoxGeometry(), material=new T.MeshStandardMaterial()
  const parts=[4,0,2].map(at=>({id:at,at,matrix:new T.Matrix4().makeTranslation(at,0,0),geometry,material}))
  const batch=settledParts(T,parts)
  const [mesh]=batch.root.children
  assert.equal(batch.root.children.length,1)
  assert.deepEqual(mesh.userData.partIds,[0,2,4])
  for(const [t,n] of [[-1,0],[2,2],[9,3],[1,1],[2,2]]){
    batch.seek(t)
    assert.equal(mesh.count,n)
    const hits=new T.Raycaster(new T.Vector3(2,0,4),new T.Vector3(0,0,-1)).intersectObject(mesh)
    assert.equal(hits.length>0,n>=2)
    if(hits.length)assert.equal(mesh.userData.partIds[hits[0].instanceId],2)
  }
  assert.throws(()=>settledParts(T,[...parts,parts[0]]))
  assert.throws(()=>settledParts(T,[{...parts[0],matrix:new T.Matrix4().makeScale(-1,1,1)}]))
  batch.dispose()
  assert.equal(batch.root.children.length,0)
})
