"""Static-strength check, step 2 (EV-77): lower-bound (statically admissible) load distribution as a linear programme.
ADVISORY ONLY: under the assumptions below it can show that SOME admissible distribution exists; it never shows that a real
build holds. T = 0.98 N per stud is taken from StableLego (Liu et al. 2024); its measurement method is unpublished, so the
value is unverified. Static self-weight only: no impact, creep, handling or people loads. Input: the contacts JSON from
scripts/lib/ldraw-strength.mjs (scripts/ldraw-strength.mjs runs both steps). Needs numpy and scipy (HiGHS).
Ported unchanged in its maths from a mega-build project tool (2026-11-28/29).

Each part is a rigid body in static equilibrium under its weight (6 equations about its centre of mass).
Each seated stud (ldraw-strength.mjs, the order gate's stud test) carries, between stud owner A and receiver B:
  t      >= 0   clutch tension along the stud axis (pull-out), at the stud axis, limited by T per stud
  fu,fw  free   lateral force at the stud axis (form-locked stud in its socket; limited only by ABS strength)
  c1..c4 >= 0   compression on the contact plane at the four corners of the stud's cell (+-4 mm), unlimited
Non-stud joints (clips, hinges, minifig, axle) are ball joints: 3 force components, no moment, each |f| <= Tj.
Parts that touch the table (ground) are fixed.  Every equilibrium row has a penalised slack: a part that no
admissible distribution can hold (a mechanism or an unattached part) shows up as slack, not as an infeasible LP.

Stage 1a: minimise sum(slack) with capacity unlimited -> parts no distribution can hold (mechanisms, unattached)
Stage 1b: keep that slack, minimise U (largest t/T over all studs, |f|/Tj over joints) -> holds iff U <= 1, no slack
Large models: HiGHS interior point without crossover (an interior optimum; values agree with the vertex optimum to the
solver tolerance; crossover took > 20 min and was not needed for the objective value).
Stage 2: keep U <= U1 (x 1.0001) and slack at stage-1 total, minimise sum over parts of u_p (u_p = largest
         utilisation of a connection of part p) + 1e-3 * sum(t/T)  -> a favourable spread used for the per-area map.
By the lower-bound theorem of plasticity (rigid-plastic, ductile connections), a distribution with every connection
within capacity shows the MODEL can stand under these assumptions (not the real bricks); U is linear in 1/T, so
U(T') = U(T) * T / T' exactly.

Usage: python ldraw-strength.py <contacts.json> <out.json> [--T 0.98] [--Tj 0.98]
"""
import json, sys, time
import numpy as np
from scipy.sparse import coo_matrix
from scipy.optimize import linprog

args = sys.argv[1:]
inp, out = args[0], args[1]
T = float(args[args.index("--T") + 1]) if "--T" in args else 0.98   # N per stud (StableLego, Liu et al. 2024, Sec. IV)
TJ = float(args[args.index("--Tj") + 1]) if "--Tj" in args else T  # N per joint component (ASSUMPTION: one stud)
G = 9.80665e-3   # N per gram
H = 4.0          # mm: half a stud pitch (8 mm), the stud cell's corner offset
M_SLACK = 1000.0
MSCALE = 0.1     # moment rows (N mm) scaled to be comparable with force rows (N)

t0 = time.time()
D = json.load(open(inp))
parts, studs, joints = D["parts"], D["studs"], D["joints"]
N = len(parts)
free = np.array([not p["ground"] for p in parts])
row0 = -np.ones(N, dtype=np.int64)
row0[free] = np.arange(free.sum()) * 6
nrow = int(free.sum()) * 6
com = np.array([p["com"] for p in parts], dtype=float)
mass = np.array([p["mass"] for p in parts], dtype=float)

R, C, V = [], [], []
def add(part, col, d, r, sign):
    """column col applies sign*d (unit) at point r on part."""
    if not free[part]:
        return
    b = row0[part]
    f = sign * d
    m = np.cross(r - com[part], f) * MSCALE
    for k in range(3):
        if f[k] != 0: R.append(b + k); C.append(col); V.append(f[k])
        if m[k] != 0: R.append(b + 3 + k); C.append(col); V.append(m[k])

def basis(n):
    a = np.array([1.0, 0, 0]) if abs(n[0]) < 0.9 else np.array([0, 0, 1.0])
    u = np.cross(n, a); u /= np.linalg.norm(u)
    w = np.cross(n, u)
    return u, w

def hull2(pts):
    """convex hull (monotone chain) of 2D points, as indices."""
    idx = sorted(range(len(pts)), key=lambda i: (pts[i][0], pts[i][1]))
    def cr(o, a, b): return (pts[a][0]-pts[o][0])*(pts[b][1]-pts[o][1]) - (pts[a][1]-pts[o][1])*(pts[b][0]-pts[o][0])
    lo, hi = [], []
    for i in idx:
        while len(lo) >= 2 and cr(lo[-2], lo[-1], i) <= 1e-9: lo.pop()
        lo.append(i)
    for i in reversed(idx):
        while len(hi) >= 2 and cr(hi[-2], hi[-1], i) <= 1e-9: hi.pop()
        hi.append(i)
    h = lo[:-1] + hi[:-1]
    return h if h else idx[:1]

ns = len(studs); nj = len(joints)
col = 0
stud_t = np.zeros(ns, dtype=np.int64)
# Studs are grouped per connection (stud owner A, receiver B, stud direction). Exact reduction, not an approximation:
# with unlimited lateral strength, the lateral forces of k >= 2 studs are equivalent to one free lateral force plus a
# free torsion about the stud axis (one stud: no torsion); unlimited compression anywhere in the stud cells is
# equivalent to compression at the corners of the convex hull of those cells. Each stud keeps its own tension (capped).
groups = {}
for i, s in enumerate(studs):
    n = np.array(s["n"], float); n /= np.linalg.norm(n)
    key = (s["a"], s["b"], tuple(np.round(n, 2)))
    groups.setdefault(key, []).append(i)
ngroups = len(groups)
freecols = []
for (a, b, _), mem in groups.items():
    n = np.array(studs[mem[0]]["n"], float); n /= np.linalg.norm(n)
    u, w = basis(n)
    P = np.array([studs[i]["p"] for i in mem], float)
    for k, i in enumerate(mem):
        stud_t[i] = col
        add(a, col, n, P[k], +1); add(b, col, n, P[k], -1); col += 1   # tension pulls A toward B
    c = P.mean(axis=0)
    for d in (u, w):
        add(a, col, d, c, +1); add(b, col, d, c, -1); freecols.append(col); col += 1   # lateral (form-locked studs)
    if len(mem) >= 2:                                                    # torsion about the stud axis
        for part, sg in ((a, 1.0), (b, -1.0)):
            if free[part]:
                for k in range(3):
                    if n[k] != 0: R.append(row0[part] + 3 + k); C.append(col); V.append(sg * n[k] * MSCALE)
        freecols.append(col); col += 1
    corners = []
    for q in P:
        for su in (-1, 1):
            for sw in (-1, 1):
                corners.append(q + H * (su * u + sw * w))
    corners = np.array(corners)
    uv = [(float(np.dot(x - c, u)), float(np.dot(x - c, w))) for x in corners]
    for hidx in hull2(uv):
        add(a, col, n, corners[hidx], -1); add(b, col, n, corners[hidx], +1); col += 1   # compression pushes A away from B
nstudcols = col
joint_c = np.zeros(nj, dtype=np.int64)
for i, j in enumerate(joints):
    a, b = j["a"], j["b"]; p = np.array(j["p"], float)
    joint_c[i] = col
    for k in range(3):
        d = np.zeros(3); d[k] = 1
        add(a, col, d, p, +1); add(b, col, d, p, -1); col += 1
nforce = col
# slacks: +/- per equilibrium row
slack0 = col
for r in range(nrow):
    R.append(r); C.append(col); V.append(1.0); col += 1
    R.append(r); C.append(col); V.append(-1.0); col += 1
iU = col; col += 1
# part maxima u_p (stage 2)
up0 = col; col += N
ncol = col
Aeq = coo_matrix((V, (R, C)), shape=(nrow, ncol)).tocsr()
beq = np.zeros(nrow)
fr = np.where(free)[0]
beq[row0[fr] + 1] = -mass[fr] * G   # sum of connection forces = - weight (gravity is +Y)
print(f"parts {N} free {free.sum()} studs {ns} groups {ngroups} joints {nj} cols {ncol} rows {nrow} build {time.time()-t0:.1f}s", flush=True)

lb = np.zeros(ncol); ub = np.full(ncol, np.inf)
lb[np.array(freecols, dtype=np.int64)] = -np.inf
for i in range(nj):
    lb[joint_c[i]:joint_c[i] + 3] = -np.inf

def cap_rows(target):
    """rows: t_i - T*target <= 0 ; +-f_jk - TJ*target <= 0 ; target is a column index or an array of columns per row."""
    R2, C2, V2 = [], [], []
    r = 0
    for i in range(ns):
        R2 += [r, r]; C2 += [stud_t[i], target(("s", i))]; V2 += [1.0, -T]; r += 1
    for i in range(nj):
        for k in range(3):
            for sg in (1.0, -1.0):
                R2 += [r, r]; C2 += [joint_c[i] + k, target(("j", i))]; V2 += [sg, -TJ]; r += 1
    return R2, C2, V2, r

# ---- stage 1 (lexicographic): 1a the least equilibrium residual any distribution leaves (capacity unlimited) = parts
# no admissible distribution can hold at any clutch strength (mechanisms / unattached); 1b with that residual fixed,
# the least largest utilisation U.  (A single weighted objective would let the LP trade a light part's weight for U.)
R2, C2, V2, nr = cap_rows(lambda e: iU)
Aub = coo_matrix((V2, (R2, C2)), shape=(nr, ncol)).tocsr()
ub1 = ub.copy(); ub1[up0:] = 0  # u_p unused in stage 1
OPT = {"disp": True, "run_crossover": "off"} if ncol > 200000 else {}
METH = "highs-ipm" if ncol > 200000 else "highs"
c1a = np.zeros(ncol); c1a[slack0:iU] = 1.0
FROM = args[args.index("--from") + 1] if "--from" in args else None   # reuse U and slack of an earlier stage-1 run
if FROM:
    prev = json.load(open(FROM)); U1 = float(prev["U"]); S1 = float(prev["slackTotal"])
    print(f"stage1 from {FROM}: U1 {U1:.4f} slack {S1:.6f}", flush=True)
res1a = None if FROM else linprog(c1a, A_ub=Aub, b_ub=np.zeros(nr), A_eq=Aeq, b_eq=beq, bounds=np.column_stack([lb, ub1]), method=METH, options=OPT)
if not FROM:
    print("stage1a", res1a.status, res1a.message, f"{time.time()-t0:.1f}s", flush=True)
    if res1a.status != 0:
        json.dump({"error": res1a.message}, open(out, "w")); sys.exit(1)
    S1 = float(res1a.x[slack0:iU].sum())
SLACK_CAP = S1 * 1.0001 + 1e-7
if not FROM:
    Aub1b = coo_matrix((V2 + [1.0] * (iU - slack0), (R2 + [nr] * (iU - slack0), C2 + list(range(slack0, iU)))), shape=(nr + 1, ncol)).tocsr()
    b1b = np.zeros(nr + 1); b1b[-1] = SLACK_CAP
    c1 = np.zeros(ncol); c1[iU] = 1.0
    res1 = linprog(c1, A_ub=Aub1b, b_ub=b1b, A_eq=Aeq, b_eq=beq, bounds=np.column_stack([lb, ub1]), method=METH, options=OPT)
    print("stage1b", res1.status, res1.message, f"{time.time()-t0:.1f}s", flush=True)
    if res1.status != 0:
        json.dump({"error": res1.message}, open(out, "w")); sys.exit(1)
    U1 = float(res1.x[iU])
    print(f"U1 {U1:.4f} slack {S1:.6f}", flush=True)
# stage 2 keeps U and the residual within 1 % (interior-point optima are exact only to the solver tolerance; a tighter
# cap made the r18 stage-2 LP report "primal infeasible")
SLACK_CAP2 = S1 * 1.01 + 1e-6
U_CAP2 = U1 * 1.01 + 1e-6

# ---- stage 2
def owner_cols(e):
    return e
R3, C3, V3 = [], [], []
r = 0
caps = []  # (row, kind, idx)
for i, s in enumerate(studs):
    for p in (s["a"], s["b"]):
        R3 += [r, r]; C3 += [stud_t[i], up0 + p]; V3 += [1.0, -T]; r += 1
for i, j in enumerate(joints):
    for p in (j["a"], j["b"]):
        for k in range(3):
            for sg in (1.0, -1.0):
                R3 += [r, r]; C3 += [joint_c[i] + k, up0 + p]; V3 += [sg, -TJ]; r += 1
# keep U1 as plain variable bounds (t <= U_CAP2 * T, |f| <= U_CAP2 * Tj): no shared U column, which as a dense column
# made the interior-point stage 2 stall on r18/r20.  Residual: with S1 ~ 0 every slack is bounded by 1e-9 (N or
# 0.1 N mm per row); otherwise one row keeps the slack total <= SLACK_CAP2.
lb2 = lb.copy(); ub2 = ub.copy(); ub2[iU] = 0; lb2[iU] = 0
ub2[stud_t] = U_CAP2 * T
for i in range(nj):
    lb2[joint_c[i]:joint_c[i] + 3] = -U_CAP2 * TJ; ub2[joint_c[i]:joint_c[i] + 3] = U_CAP2 * TJ
Rk, Ck, Vk, nr3 = list(R3), list(C3), list(V3), r
if S1 < 1e-5:
    ub2[slack0:iU] = 1e-9
else:
    Rk += [nr3] * (iU - slack0); Ck += list(range(slack0, iU)); Vk += [1.0] * (iU - slack0); nr3 += 1
Aub2 = coo_matrix((Vk, (Rk, Ck)), shape=(nr3, ncol)).tocsr()
bub2 = np.zeros(nr3)
if nr3 > r: bub2[-1] = SLACK_CAP2
c2 = np.zeros(ncol); c2[up0:up0 + N] = 1.0
for i in range(ns):
    c2[stud_t[i]] = 1e-3 / T
OPT2 = dict(OPT, run_crossover="on") if ("--xover" in args and OPT) else OPT
res2 = linprog(c2, A_ub=Aub2, b_ub=bub2, A_eq=Aeq, b_eq=beq, bounds=np.column_stack([lb2, ub2]), method=METH, options=OPT2)
print("stage2", res2.status, res2.message, f"{time.time()-t0:.1f}s", flush=True)
if res2.status != 0:
    # no silent fallback: an interior stage-1 point is not a meaningful per-part map
    json.dump({"error": "stage 2 failed: " + res2.message, "U": U1, "slackTotal": S1}, open(out, "w")); sys.exit(2)
x = res2.x
stage = 2

tt = x[stud_t]
ut = tt / T
uj = np.array([np.abs(x[joint_c[i]:joint_c[i] + 3]).max() / TJ for i in range(nj)]) if nj else np.zeros(0)
sl = x[slack0:iU].reshape(-1, 2)
slack_row = sl[:, 0] - sl[:, 1]
part_slack = np.zeros(N)
for p in fr:
    v = slack_row[row0[p]:row0[p] + 6]
    part_slack[p] = float(np.abs(v[:3]).sum() + np.abs(v[3:]).sum() / MSCALE / 10.0)  # N + (N mm)/10 mm
part_u = np.zeros(N)
for i, s in enumerate(studs):
    for p in (s["a"], s["b"]):
        part_u[p] = max(part_u[p], ut[i])
for i, j in enumerate(joints):
    for p in (j["a"], j["b"]):
        part_u[p] = max(part_u[p], uj[i])
res = {
    "T": T, "Tj": TJ, "stage": stage, "U": U1, "slackTotal": S1, "holds": bool(U1 <= 1 and S1 < 1e-5),
    "Tneeded": U1 * T, "seconds": round(time.time() - t0, 1),
    "studU": [round(float(v), 5) for v in ut], "jointU": [round(float(v), 5) for v in uj],
    "partU": [round(float(v), 5) for v in part_u], "partSlack": [round(float(v), 6) for v in part_slack],
}
json.dump(res, open(out, "w"))
print(json.dumps({k: res[k] for k in ("T", "U", "slackTotal", "holds", "Tneeded", "stage", "seconds")}), flush=True)
