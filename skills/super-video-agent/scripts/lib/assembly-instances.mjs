// Optional Three.js adapter for repeated, settled, opaque parts.
// Caller owns resources and supplies final transforms in the batch parent's space.
export function settledParts(THREE, parts) {
  const groups = new Map(), ids = new Set()
  for (const part of parts) {
    const { id, geometry, material, matrix, at } = part
    if (id == null || ids.has(id) || !Number.isFinite(at) ||
        !geometry?.isBufferGeometry || !material?.isMaterial || material.transparent ||
        material.opacity < 1 || material.transmission > 0 || !matrix?.isMatrix4 ||
        !matrix.elements.every(Number.isFinite) || !(matrix.determinant()>0))
      throw Error('Expected unique opaque static parts with positive transforms')
    ids.add(id)
    const key = geometry.uuid + ':' + material.uuid
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(part)
  }
  const root = new THREE.Group(), batches = []
  for (const group of groups.values()) {
    group.sort((a,b)=>a.at-b.at)
    const mesh = new THREE.InstancedMesh(group[0].geometry,group[0].material,group.length)
    group.forEach(({matrix}, i)=>mesh.setMatrixAt(i,matrix))
    mesh.instanceMatrix.needsUpdate=true
    // Conservative bounds for every prefix, including backwards seeks.
    mesh.computeBoundingSphere()
    mesh.computeBoundingBox()
    mesh.userData.partIds=group.map(p=>p.id)
    mesh.count=0
    root.add(mesh)
    batches.push({mesh,times:group.map(p=>p.at)})
  }
  return {root,seek(t) {
    if (!Number.isFinite(t)) throw Error('Expected seconds')
    for (const {mesh,times} of batches) {
      let lo=0, hi=times.length
      while (lo<hi) {
        const mid=Math.floor((lo+hi)/2)
        if (times[mid]<=t) lo=mid+1
        else hi=mid
      }
      mesh.count=lo
    }
  },dispose() {
    for (const {mesh} of batches) mesh.dispose()
    root.clear()
    batches.length=0
  }}
}
