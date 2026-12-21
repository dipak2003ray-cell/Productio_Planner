"""
Production Planner - prototype scheduler (rule tester), version 1.3.1
Reads Production_Planner_Test_Dataset.xlsx (v1.3 layout) and plans the open orders with a simple forward,
priority-ordered, finite-capacity scheduler that follows the rules of specification v1.3.

Decisions built in (D numbers of Section 2.5):
  D21  machine minutes = ceil((setup + run) / speed_factor / OEE); OEE once, per machine (D22)
  D23  the routing step's skill counts; the machine skill is information only
  D24  operator model = headcount pools per skill and shift
  D25  crew rows per step (Step_Crew sheet): Operator and Helper rows, booked for the whole block
  D26  crew is booked for the whole block of an overlapped step, including waiting minutes
  D28  link SS_FF (start after a transfer quantity, end after an explicit finish lag rounded up to a whole minute)
  D29  join released in sets (Release set qty): behaves as OVERLAP After units with the set size
  D30  chained overlaps: output curve packed at the end of the block
  D31  quantity rounding: round up once per step from the full-precision chain
  D32  setup family on groups with setup_by_family (powder coat only, D33)
  D34  splitting an operation over machines of a group is a SUGGESTION (confirmed by the planner)
  D35  minimum split lot 25 (assumption: gain at least 15 minutes)
  D36  suggestion 'split by available material'
  D37  release lead of one working day on the calendar of the first operation's machine
  D39  despatch prep counted in working days of the last operation's machine
  D40  planning horizon 28 days (flagged, not cut)
  D42  waiting penalty 10 per hour on the constraint, 2 elsewhere (reported)
  D43  every run writes a Plan Run record (input hash, parameters); the heuristic is deterministic
  D74  split suggestions are shown in the Planning Workspace only for late or at-risk batches or a gain of 60 minutes or more (visible_split_suggestions)
  D75  batches off the constraint path are placed backward from the due date minus the buffers, never before release (rope_plan)
  D49  group load ratio: OEE applied once (stretched minutes / raw working minutes); constraint 90, near 80 percent
Not in the rule tester (production engine only): CP-SAT, local search, drum passes (D41), campaign pull-forward (D38),
frozen window, capital blocked, Named mode.
It is a rule tester, NOT the production optimiser.
"""
import math, bisect, hashlib, datetime as dt, sys
from collections import defaultdict
from openpyxl import load_workbook

ENGINE_VERSION = 'prototype 1.3.1'
BASE_SERIAL = 46370           # Mon 14-Dec-2026 (Excel serial)
BASE_DATE = dt.datetime(2026, 12, 14)
HORIZON_DAYS = 90             # calculation window (the planning horizon of D40 is a flag, see PLAN_HORIZON_DAYS)

def tmin(v):
    if isinstance(v, dt.time): return v.hour*60 + v.minute
    return round(float(v)*1440)

def to_serial(v):
    if isinstance(v, (dt.datetime, dt.date)):
        d = v if isinstance(v, dt.datetime) else dt.datetime(v.year, v.month, v.day)
        return (d - dt.datetime(1899, 12, 30)).days
    return int(v)

def fmt(t):
    if t is None or t == math.inf: return ''
    return (BASE_DATE + dt.timedelta(minutes=float(t))).strftime('%a %d-%b %H:%M')

def to_dt(t):
    return BASE_DATE + dt.timedelta(minutes=float(t))

def file_hash(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f: h.update(f.read())
    return h.hexdigest()[:16]

def load(path):
    wb = load_workbook(path, data_only=True)
    def table(name, first):
        ws = wb[name]; rows = list(ws.iter_rows(values_only=True))
        h = next(i for i, r in enumerate(rows) if r and r[0] == first)
        hdr = [c for c in rows[h]]
        out = []
        for r in rows[h+1:]:
            if r[0] is None: break
            out.append(dict(zip(hdr, r)))
        return out
    D = {}
    D['orders'] = table('Orders', 'Order line')
    D['routing'] = table('Routing', 'Key')
    D['crew'] = table('Step_Crew', 'Key (product|op)')
    D['bom'] = table('BOM', 'Product ID')
    D['machines'] = table('Machines', 'Machine ID')
    D['skills'] = table('Skills', 'Skill code')
    D['stock'] = table('Stock', 'Material code')
    D['op_check'] = table('Order_Ops', 'Order line')
    D['mat_check'] = table('Material_Check', 'Material code')
    D['committed'] = table('Committed_Load', 'Machine group')
    D['settings'] = {r['Key']: r['Value'] for r in table('Settings', 'Key')}
    ws = wb['Shifts_Calendar']; rows = list(ws.iter_rows(values_only=True))
    D['holidays'] = []; D['downtime'] = []
    mode = None
    for r in rows:
        if r[0] == 'Date': mode = 'h'; continue
        if r[0] == 'Machine': mode = 'd'; continue
        if mode == 'h' and r[0] is not None and r[1] is not None and not isinstance(r[0], str):
            D['holidays'].append(to_serial(r[0]) - BASE_SERIAL)
        if mode == 'd' and r[0] is not None and isinstance(r[0], str) and r[1] is not None:
            D['downtime'].append((r[0], to_serial(r[1]) - BASE_SERIAL, tmin(r[2]), tmin(r[3])))
    D['path'] = path
    return D

# ---- calendar -----------------------------------------------------------------------------
A_START, A_END = 480, 990
B_START, B_END = 990, 1470
A_BREAKS = [(630, 640), (750, 780), (900, 910)]
B_BREAKS = [(1110, 1120), (1230, 1260), (1350, 1360)]

def seg_minus(seg, cuts):
    a, b = seg; out = [(a, b)]
    for c, d in cuts:
        nxt = []
        for x, y in out:
            if d <= x or c >= y: nxt.append((x, y)); continue
            if c > x: nxt.append((x, c))
            if d < y: nxt.append((d, y))
        out = nxt
    return out

class Machine:
    def __init__(self, row, D, oee_on):
        self.id = row['Machine ID']; self.group = row['Group']
        self.shiftA = int(row['Shift A']); self.shiftB = int(row['Shift B'])
        self.oee = float(row['OEE']) if oee_on else 1.0
        self.speed = float(row.get('Speed factor') or 1.0)
        self.info_skill = row.get('Info skill (information only)')
        self.segs = []
        downs = [(d*1440+s, d*1440+e) for (m, d, s, e) in D['downtime'] if m == self.id]
        for d in range(HORIZON_DAYS):
            wd = d % 7
            if wd == 6 or d in D['holidays']: continue
            if self.shiftA:
                for s in seg_minus((d*1440+A_START, d*1440+A_END), [(d*1440+a, d*1440+b) for a, b in A_BREAKS]): self.segs.append(s)
            if self.shiftB and wd <= 4:
                for s in seg_minus((d*1440+B_START, d*1440+B_END), [(d*1440+a, d*1440+b) for a, b in B_BREAKS]): self.segs.append(s)
        for dn in downs:
            nsegs = []
            for s in self.segs: nsegs += seg_minus(s, [dn])
            self.segs = nsegs
        self.segs.sort()
        self.starts = [s[0] for s in self.segs]
        self.book = []                       # (start, end, job, opno, product, family)
    def idx_at_or_after(self, t):
        i = bisect.bisect_right(self.starts, t) - 1
        if i >= 0 and self.segs[i][1] > t: return i
        return i + 1
    def next_work(self, t):
        i = self.idx_at_or_after(t)
        if i >= len(self.segs): return math.inf
        return max(self.segs[i][0], t)
    def advance(self, s, Dm):
        i = self.idx_at_or_after(s)
        if i >= len(self.segs): return math.inf
        t = max(self.segs[i][0], s); rem = Dm
        while True:
            a, b = self.segs[i]; t = max(t, a)
            use = min(rem, b - t)
            t += use; rem -= use
            if rem <= 1e-9: return t
            i += 1
            if i >= len(self.segs): return math.inf
            t = self.segs[i][0]
    def retreat(self, tend, Dm):
        # start s such that advance(s, Dm) == tend (working minutes counted backwards)
        i = bisect.bisect_left(self.starts, tend) - 1
        rem = Dm; t = tend
        while i >= 0:
            a, b = self.segs[i]; hi = min(b, t)
            if hi <= a: i -= 1; t = math.inf; continue
            use = min(rem, hi - a)
            if use >= rem - 1e-9: return hi - rem
            rem -= use; i -= 1; t = math.inf
        return -math.inf
    def conflicts(self, s, f):
        return [b for b in self.book if b[0] < f and b[1] > s]
    def working_minutes(self, a, b):
        return sum(max(0, min(y, b) - max(x, a)) for x, y in self.segs)
    def works_on_day(self, d):
        return any(d*1440 <= a < (d+1)*1440 for a, _ in self.segs)
    def day_back(self, d, n):
        """n working days before day d on this machine's calendar (D37)"""
        while n > 0 and d > 0:
            d -= 1
            if self.works_on_day(d): n -= 1
        return max(d, 0)
    def day_forward(self, d, n):
        """n working days after day d on this machine's calendar (D39)"""
        while n > 0 and d < HORIZON_DAYS - 1:
            d += 1
            if self.works_on_day(d): n -= 1
        return d

# ---- operator pools (D24) -------------------------------------------------------------------
class Pools:
    def __init__(self, skills):
        self.cap = {r['Skill code']: (int(r['Headcount shift A']), int(r['Headcount shift B'])) for r in skills}
        self.res = defaultdict(list)          # skill -> [(a, b, n)]
    def cap_at(self, skill, t):
        x = t % 1440
        a, b = self.cap[skill]
        if A_START <= x < A_END: return a
        if x >= B_START or x < B_END - 1440: return b
        return 0
    def check(self, skill, segs, n):
        """segs = working segments (a,b) the op uses. returns (ok, earliest_end_of_blocker)"""
        for a, b in segs:
            pts = {a, b}
            for (x, y, k) in self.res[skill]:
                if x < b and y > a: pts.add(max(a, x)); pts.add(min(b, y))
            for bound in (A_START, A_END, B_START, B_END - 1440):
                d0 = int(a // 1440)
                for dd in (d0, d0 + 1):
                    p = dd*1440 + bound
                    if a < p < b: pts.add(p)
            pts = sorted(pts)
            for p, q in zip(pts, pts[1:]):
                mid = (p + q) / 2
                used = sum(k for (x, y, k) in self.res[skill] if x <= mid < y)
                if used + n > self.cap_at(skill, mid):
                    blockers = [y for (x, y, k) in self.res[skill] if x <= mid < y]
                    return False, (min(blockers) if blockers else q)
        return True, None
    def add(self, skill, a, b, n):
        self.res[skill].append((a, b, n))

# ---- model ----------------------------------------------------------------------------------
def build_jobs(D, mat_splits=None, sets=None):
    """mat_splits: {order_line: (good_A, good_B)} splits a line into two lines A and B (R32).
       sets: {(product, op): set_qty} overrides Release set qty (D29)."""
    routing = defaultdict(list)
    for r in D['routing']: routing[r['Product ID']].append(r)
    bom = defaultdict(list)
    for r in D['bom']: bom[(r['Product ID'], int(r['Consumed at op']))].append(r)
    crew = defaultdict(lambda: defaultdict(int))     # (product, op) -> skill -> count   (D25)
    for r in D['crew']:
        prod, op = r['Key (product|op)'].split('|')
        crew[(prod, int(op))][r['Skill']] += int(r['Count'])
    orders = []
    for o in D['orders']:
        if mat_splits and o['Order line'] in mat_splits:
            ga, gb = mat_splits[o['Order line']]
            for suf, q in (('A', ga), ('B', gb)):
                oo = dict(o); oo['Order line'] = o['Order line'] + suf; oo['Qty (good pcs)'] = q
                orders.append(oo)
        else:
            orders.append(o)
    jobs = []
    for o in orders:
        steps = {}
        for r in routing[o['Product ID']]:
            op = int(r['Op no'])
            preds = [] if r['Predecessor ops'] in (None, '') else [int(x) for x in str(r['Predecessor ops']).replace(' ', '').split(',')]
            rel = 'SS_FF' if r['Relation'] in ('SS+FF', 'SS_FF') else r['Relation']
            setq = (sets or {}).get((o['Product ID'], op), r.get('Release set qty (v1.3)'))
            steps[op] = dict(op=op, name=r['Step name'], group=r['Machine group'], elig=[x.strip() for x in r['Eligible machines (preferred first)'].split(',')],
                             setup=float(r['Setup min']), repeat=float(r['Repeat setup min (v1.3)']), family=r['Setup family (v1.3)'],
                             run=float(r['Run min/pc']), crew=dict(crew[(o['Product ID'], op)]), yld=float(r['Yield %']),
                             preds=preds, rel=rel, tb=r['Transfer batch (pcs)'], fflag=float(r['FF lag (min)'] or 0),
                             setq=float(setq) if setq else None, notes=r['Notes / overlap rule'] or '')
        succ = defaultdict(list)
        for op, s in steps.items():
            for p in s['preds']: succ[p].append(op)
        factor = {}
        def f(op):
            if op in factor: return factor[op]
            out = 1.0 if not succ[op] else sum(f(x) for x in succ[op])
            factor[op] = out / steps[op]['yld']
            return factor[op]
        for op in steps: f(op)
        qty = float(o['Qty (good pcs)'])
        for op, s in steps.items():
            s['factor'] = factor[op]
            s['startq'] = math.ceil(qty * factor[op] - 1e-9)              # D31: round up once per step
            s['mats'] = [(b['Material code'], float(b['Qty per piece']) * s['startq']) for b in bom[(o['Product ID'], op)]]
            s['mats_pp'] = [(b['Material code'], float(b['Qty per piece'])) for b in bom[(o['Product ID'], op)]]
        jobs.append(dict(id=o['Order line'], order=o['Order ID'], cust=o['Customer'], prod=o['Product ID'], qty=qty,
                         due=to_serial(o['Due date']) - BASE_SERIAL, prio=o['Customer priority'], steps=steps, ops={}, nb=0))
    return jobs

def topo(steps):
    done, order = set(), []
    while len(order) < len(steps):
        for op in sorted(steps):
            if op not in done and all(p in done for p in steps[op]['preds']):
                done.add(op); order.append(op)
    return order

def plan(path_or_D, oee_on=True, rule='R14', bg=None, splits=None, mat_splits=None, sets=None, not_before=None):
    """splits: {(order_line, op): n_parts}   suggestions that the planner accepted (D34)
       mat_splits: {order_line: (good_A, good_B)}   split by available material accepted (D36)
       sets: {(product, op): set qty}   join released in sets (D29)
       not_before: {order_line: minute}   rope release gate (R25), rule-tester approximation"""
    D = path_or_D if isinstance(path_or_D, dict) else load(path_or_D)
    S = D['settings']
    fam_groups = {x.strip() for x in str(S.get('setup_by_family_groups', '')).split(',') if x.strip()}
    minlot = float(S.get('min_split_lot_qty', 25))
    machines = {r['Machine ID']: Machine(r, D, oee_on) for r in D['machines']}
    if bg:
        for m in machines.values(): m.oee *= (1 - bg.get(m.group, 0))
    pools = Pools(D['skills'])
    stock = {r['Material code']: float(r['Available']) for r in D['stock']}
    po = {r['Material code']: [(to_serial(r['PO due date']) - BASE_SERIAL) * 1440 + 480, float(r['Open PO qty'])] for r in D['stock'] if r['Open PO qty']}
    jobs = build_jobs(D, mat_splits, sets)
    for j in jobs:
        if not_before and j['id'] in not_before: j['nb'] = not_before[j['id']]
    rank = {'A': 0, 'B': 1, 'C': 2}
    if rule == 'R14':   jobs.sort(key=lambda j: (rank[j['prio']], j['due'], j['id']))
    else:               jobs.sort(key=lambda j: (j['due'], rank[j['prio']], j['id']))

    def mat_ready(mats):
        t = 0.0; takes = []; info = []
        for code, q in mats:
            have = stock.get(code, 0.0)
            if have >= q - 1e-9: takes.append((code, q, 0)); continue
            pt, pq = po.get(code, [math.inf, 0.0])
            info.append(dict(code=code, need=q, have=have, po_time=pt, po_qty=pq))
            if have + pq >= q - 1e-9:
                t = max(t, pt); takes.append((code, q, pq - max(0, q - have)))
            else: t = math.inf; takes.append((code, q, None))
        return t, takes, info

    def setup_for(m, s, j, opno, t0):
        prev = [b for b in m.book if b[1] <= t0]
        last = max(prev, key=lambda b: b[1]) if prev else None
        if m.group in fam_groups:                                   # D32: family test replaces the R22 test
            if s['family'] and last and last[5] == s['family']: return s['repeat']
            return s['setup']
        if last and last[4] == j['prod'] and last[3] == opno: return s['repeat']      # R22 same step, same item
        return s['setup']

    def place(j, s, opno, qty, earliest, links, exclude=()):
        best = None
        for pref, mid in enumerate(s['elig']):
            if mid in exclude: continue
            m = machines[mid]; t0 = m.next_work(earliest); guard = 0
            unit = s['run'] / m.speed / m.oee
            lgs = []
            for pe, kind, val in links:
                lg = val if kind == 'ff' else math.ceil(val * unit - 1e-9)     # SS_FF lag, or OVERLAP tail of the set
                lgs.append((pe, lg))
            min_fin = max([m.advance(m.next_work(pe), lg) for pe, lg in lgs] or [0.0])
            while t0 < math.inf and guard < 4000:
                guard += 1
                setup = setup_for(m, s, j, opno, t0)
                Dm = math.ceil((setup + s['run'] * qty) / m.speed / m.oee - 1e-9)          # R6, D21
                f = max(m.advance(t0, Dm), min_fin)
                if min_fin and f == min_fin:
                    late = m.retreat(min_fin, Dm)
                    if late > t0: t0 = m.next_work(late); f = max(m.advance(t0, Dm), min_fin)
                c = m.conflicts(t0, f)
                if c: t0 = m.next_work(max(b[1] for b in c)); continue
                segs = [(max(a, t0), min(b, f)) for a, b in m.segs if a < f and b > t0]
                ok_all = True; push = None
                for sk, n in s['crew'].items():
                    ok, blk = pools.check(sk, segs, n)
                    if not ok: ok_all = False; push = blk if push is None else min(push, blk)
                if not ok_all: t0 = m.next_work(push); continue
                cand = dict(f=f, pref=pref, mid=mid, t0=t0, setup=setup, setup_eff=setup / m.speed / m.oee, Dm=Dm, segs=segs, qty=qty)
                if best is None or (cand['f'], cand['pref']) < (best['f'], best['pref']): best = cand
                break
        return best

    def commit(j, s, opno, cand):
        m = machines[cand['mid']]
        m.book.append((cand['t0'], cand['f'], j['id'], opno, j['prod'], s['family']))
        for sk, n in s['crew'].items():
            for (a_, b_) in cand['segs']: pools.add(sk, a_, b_, n)
        block = m.working_minutes(cand['t0'], cand['f'])
        cand['block'] = block; cand['wait'] = max(0.0, block - cand['Dm'])
        cand['prod_start'] = m.retreat(cand['f'], cand['Dm'])          # D30: productive part packed at the end of the block

    for j in jobs:
        for opno in topo(j['steps']):
            s = j['steps'][opno]
            earliest = float(j['nb']); links = []; blocked = False
            for p in s['preds']:
                P = j['ops'][p]
                if P['end'] is None: blocked = True; break
                if P.get('parts'):                          # split predecessor: successor waits for all parts (sum of curves at the end)
                    earliest = max(earliest, P['end']); continue
                pm = machines[P['machine']]; ps = j['steps'][p]
                unitP = ps['run'] / pm.speed / pm.oee
                if s['rel'] == 'SS_FF':                     # D28
                    T = pm.advance(P['prod_start'], P['setup_eff'] + float(s['tb']) * unitP)
                    earliest = max(earliest, T)
                    links.append((P['end'], 'ff', math.ceil(max(s['fflag'], 0) - 1e-9)))
                elif s['setq']:                              # D29: join released in sets = OVERLAP After units
                    T = pm.advance(P['prod_start'], P['setup_eff'] + s['setq'] * unitP)
                    earliest = max(earliest, T)
                    links.append((P['end'], 'tail', s['setq']))
                else:
                    earliest = max(earliest, P['end'])
            if blocked:
                j['ops'][opno] = dict(machine=None, start=None, end=None, note='PREDECESSOR NOT PLACED', setup_eff=0); continue
            mt, takes, minfo = mat_ready(s['mats'])
            mat_wait = mt > earliest
            earliest = max(earliest, mt)
            if earliest == math.inf:
                j['ops'][opno] = dict(machine=None, start=None, end=None, note='NO MATERIAL', setup_eff=0); continue
            nparts = (splits or {}).get((j['id'], opno), 1)
            cands = []
            if nparts == 1:
                c = place(j, s, opno, s['startq'], earliest, links)
                if c: commit(j, s, opno, c); cands.append(c)
            else:
                base_q = s['startq'] // nparts; extra = s['startq'] - base_q * nparts
                used = []
                for k in range(nparts):
                    q = base_q + (1 if k < extra else 0)
                    c = place(j, s, opno, q, earliest, links, exclude=used)
                    if not c: cands = []; break
                    commit(j, s, opno, c); cands.append(c); used.append(c['mid'])
            if not cands:
                j['ops'][opno] = dict(machine=None, start=None, end=None, note='NO SLOT', setup_eff=0); continue
            for code, q, _ in takes:
                have = stock.get(code, 0.0)
                if have >= q - 1e-9: stock[code] = have - q
                else:
                    stock[code] = 0.0
                    if code in po: po[code][1] -= (q - have)
            note = []
            if mat_wait: note.append('waits for material until ' + fmt(mt))
            if any(c['setup'] == 0 and s['setup'] > 0 for c in cands): note.append('colour-change setup waived (setup family %s)' % s['family'] if s['family'] else 'repeat setup applied')
            if s['rel'] == 'SS_FF': note.append('SS_FF: start after %s parts of op %s, end %s min after it' % (s['tb'], s['preds'], math.ceil(s['fflag'])))
            elif s['setq'] and s['preds']: note.append('join released in sets of %d' % s['setq'])
            if len(cands) > 1: note.append('split in %d parts (accepted suggestion)' % len(cands))
            first = min(cands, key=lambda c: c['t0'])
            j['ops'][opno] = dict(machine='+'.join(c['mid'] for c in cands), start=first['t0'], end=max(c['f'] for c in cands),
                                  setup_eff=first['setup_eff'], prod_start=first['prod_start'], minutes=sum(c['Dm'] for c in cands),
                                  setup=first['setup'], wait=sum(c['wait'] for c in cands), block=sum(c['block'] for c in cands),
                                  parts=cands if len(cands) > 1 else None, qty=s['startq'], mat=minfo,
                                  note='; '.join(note), machine_ids=[c['mid'] for c in cands], cands=cands)
    return D, machines, pools, jobs

# ---- results ----------------------------------------------------------------------------------
def job_finish(j):
    ends = [o['end'] for o in j['ops'].values() if o['end'] is not None]
    return max(ends) if ends else None

def summarize(D, machines, jobs):
    S = D['settings']; prep = int(S.get('despatch_prep_days', 1)); lead = int(S.get('release_lead_working_days', 1))
    risk_min = float(S.get('at_risk_buffer_hours', 8)) * 60      # rule-tester approximation: calendar minutes, not working minutes (R13)
    rows = []
    for j in sorted(jobs, key=lambda x: x['id']):
        placed = [(o['start'], o['machine_ids'][0]) for o in j['ops'].values() if o['start'] is not None]
        fin = job_finish(j)
        due_end = j['due'] * 1440 + 1439
        late = (fin - due_end) / 1440 if fin is not None and fin > due_end else 0
        first_start, first_machine = min(placed) if placed else (None, None)
        last_op = max((o for o in j['ops'].values() if o['end'] is not None), key=lambda o: o['end'])
        lm = machines[last_op['machine_ids'][-1]]
        # D37: release = first start minus the lead in working days on the first machine's calendar (never before now)
        rel = None
        if first_start is not None:
            fm = machines[first_machine]; d = int(first_start // 1440)
            rd = fm.day_back(d, lead)
            rel = max(0, rd * 1440 + (first_start % 1440)) if rd < d else first_start
        # D39: predicted despatch day on the calendar of the last operation's machine
        desp = lm.day_forward(int(fin // 1440), prep) if fin is not None else None
        rows.append(dict(job=j['id'], prod=j['prod'], prio=j['prio'], due=fmt(due_end), finish=fmt(fin), late_days=round(late, 2), fin=fin,
                         due_end=due_end, release=rel, despatch_day=desp, first_start=first_start,
                         at_risk=bool(fin is not None and late == 0 and due_end - fin < risk_min)))
    return rows

def group_load(D, machines, jobs, extra_hours=None):
    """D21 / D49: stretched machine minutes (OEE applied once) over raw working minutes of the horizon."""
    S = D['settings']
    hz_end = (max(to_serial(o['Due date']) for o in D['orders']) - BASE_SERIAL + 1) * 1440
    booked = defaultdict(float); raw = defaultdict(float)
    for j in jobs:
        for o in j['ops'].values():
            if o.get('parts'):
                for c in o['parts']: booked[machines[c['mid']].group] += c['Dm']
            elif o['end'] is not None: booked[machines[o['machine_ids'][0]].group] += o['minutes']
    for m in machines.values(): raw[m.group] += m.working_minutes(0, hz_end)
    committed = defaultdict(float)
    for r in D['committed']: committed[r['Machine group']] += float(r['Hours']) * 60
    out = []
    thr, near = float(S['constraint_load_threshold_pct']) / 100, float(S['near_constraint_load_pct']) / 100
    for g in sorted(raw, key=lambda g: list(dict.fromkeys(m.group for m in machines.values())).index(g)):
        ratio = (booked[g] + committed[g]) / raw[g] if raw[g] else 0
        out.append(dict(group=g, raw_min=raw[g], booked_min=booked[g], committed_min=committed[g], test_ratio=booked[g] / raw[g] if raw[g] else 0, ratio=ratio))
    top = max(out, key=lambda r: r['ratio'])
    for r in out:      # Section 26.2: the constraint is the highest ratio at or above the threshold; any other group at or above the near threshold is near-constraint
        r['flag'] = 'CONSTRAINT' if (r is top and r['ratio'] >= thr) else 'NEAR-CONSTRAINT' if r['ratio'] >= near else 'OK'
    return out

def waiting_penalty(D, machines, jobs, loads):
    S = D['settings']; wc, we = float(S['w_wait_constraint']), float(S['w_wait'])
    con = max(loads, key=lambda r: r['ratio']); cg = con['group'] if con['flag'] == 'CONSTRAINT' else None
    tot = 0.0; hrs = 0.0
    for j in jobs:
        for o in j['ops'].values():
            parts = o['parts'] if o.get('parts') else ([dict(mid=o['machine_ids'][0], wait=o.get('wait', 0))] if o['end'] is not None else [])
            for c in parts:
                w = c['wait'] / 60.0
                hrs += w; tot += w * (wc if machines[c['mid']].group == cg else we)
    return dict(constraint=cg, wait_hours=hrs, penalty=tot)

def plan_run(D, label, **params):
    return dict(engine_version=ENGINE_VERSION, input_hash=file_hash(D['path']), label=label, parameters={k: v for k, v in params.items() if v not in (None, False, {})},
                settings=dict(D['settings']), deterministic=True, note='no random numbers; every sort ends with stable keys')

# ---- suggestions (D34, D36): nothing changes until the planner accepts ----------------------------
def suggest_splits(D, base=None, nmax=3, min_ops_qty=50):
    S = D['settings']; minlot = int(S['min_split_lot_qty']); mingain = float(S['split_min_gain_min'])
    Dd, mach0, _, jobs0 = base or plan(D)
    sums0 = {r['job']: r for r in summarize(Dd, mach0, jobs0)}
    out = []
    for j in sorted(jobs0, key=lambda x: x['id']):
        for opno in topo(j['steps']):
            s = j['steps'][opno]; o = j['ops'][opno]
            if o['end'] is None or len(s['elig']) < 2 or s['startq'] < 2 * minlot or s['startq'] < min_ops_qty or o.get('parts'): continue
            best = None
            for n in range(2, min(len(s['elig']), nmax) + 1):
                if s['startq'] < n * minlot: break
                _, mach1, _, jobs1 = plan(D, splits={(j['id'], opno): n})
                j1 = next(x for x in jobs1 if x['id'] == j['id']); o1 = j1['ops'][opno]
                if o1['end'] is None: continue
                gain = o['end'] - o1['end']
                sums1 = {r['job']: r for r in summarize(D, mach1, jobs1)}
                made_late = any(sums1[k]['late_days'] > 0 and sums0[k]['late_days'] == 0 for k in sums1 if k in sums0)
                if gain >= mingain and not made_late:
                    cand = dict(line=j['id'], product=j['prod'], op=opno, step=s['name'], parts=n, machines=o1['machine_ids'], qty=s['startq'],
                                part_qty=[c['qty'] for c in o1['parts']], whole_machine=o['machine_ids'][0], whole_end=o['end'], split_end=o1['end'], gain_min=gain,
                                line_finish_before=job_finish(j), line_finish_after=job_finish(j1))
                    if best is None or (cand['split_end'], cand['parts']) < (best['split_end'], best['parts']): best = cand
            if best: out.append(best)
    return out

def suggest_material_splits(D, base=None):
    S = D['settings']; minlot = int(S['min_split_lot_qty'])
    Dd, mach0, _, jobs0 = base or plan(D)
    out = []
    for j in sorted(jobs0, key=lambda x: x['id']):
        for opno in topo(j['steps']):
            o = j['steps'][opno] and j['ops'][opno]; s = j['steps'][opno]
            if not o.get('mat'): continue
            ppu = dict(s['mats_pp'])
            a_units = None
            for m in o['mat']:
                if m['have'] <= 0 or ppu.get(m['code'], 0) <= 0: continue
                u = math.floor(m['have'] / ppu[m['code']] + 1e-9)
                a_units = u if a_units is None else min(a_units, u)
            if not a_units: continue
            good_after_step = math.floor(a_units * s['yld'] + 1e-9)
            good_final = math.floor(a_units / s['factor'] + 1e-9)
            rest = int(j['qty']) - good_final
            if good_final < minlot or rest < minlot: continue
            _, mach1, _, jobs1 = plan(D, mat_splits={j['id']: (good_final, rest)})
            fa = [x for x in jobs1 if x['id'] in (j['id'] + 'A', j['id'] + 'B')]
            new_fin = max(job_finish(x) for x in fa)
            out.append(dict(line=j['id'], product=j['prod'], op=opno, step=s['name'], material=[m['code'] for m in o['mat']][0],
                            have=min(m['have'] for m in o['mat']), need=max(m['need'] for m in o['mat']), po_time=o['mat'][0]['po_time'],
                            start_units=a_units, good_after_step=good_after_step, good_final=good_final, rest_good=rest,
                            finish_before=job_finish(j), finish_after=new_fin, gain_min=job_finish(j) - new_fin,
                            part_b_start=min(x['ops'][opno]['start'] for x in fa if x['id'].endswith('B'))))
    return out

# ---- rope release gate (R25) - rule-tester approximation ---------------------------------------------
def rope_gates(D, base=None):
    """Latest start that still meets the due date: due day minus the span of the forward plan and the shipping buffer
       (constraint 16 + shipping 16 working hours, taken as 4 working days at 8 h). Release = gate minus the release lead in working days."""
    Dd, mach0, _, jobs0 = base or plan(D)
    lead = int(D['settings']['release_lead_working_days'])
    buf_days = math.ceil((float(D['settings']['constraint_buffer_hours']) + float(D['settings']['shipping_buffer_hours'])) / 8.0)   # 32 working hours at 8 h a day
    hol = set(D['holidays'])
    def wd(d): return d % 7 != 6 and d not in hol
    def back(d, n):
        while n > 0 and d > 0:
            d -= 1
            if wd(d): n -= 1
        return d
    gates = {}; rel = {}
    for j in jobs0:
        fin = job_finish(j); st = min(o['start'] for o in j['ops'].values() if o['start'] is not None)
        span = sum(1 for d in range(int(st // 1440), int(fin // 1440) + 1) if wd(d))
        gd = back(j['due'], span - 1 + buf_days)
        gates[j['id']] = max(0, gd) * 1440 + A_START
        rel[j['id']] = back(max(0, gd), lead) * 1440 + A_START
    return gates, rel


# ---- T66: shift break validation (4.6) -----------------------------------------------------------------------
def validate_shift_breaks(start_min, end_min, breaks):
    """Minutes since midnight. A shift whose end is equal to or earlier than its start ends on the next day (D5, 4.6).
       Returns the list of messages of Section 4.6 (empty when valid)."""
    end = end_min if end_min > start_min else end_min + 1440
    norm = lambda t: t if t >= start_min else t + 1440
    bs = []
    for a, b in breaks:
        a2 = norm(a); b2 = norm(b)
        if b2 <= a2: b2 += 1440
        bs.append((a2, b2))
    msgs = []
    if any(a < start_min or b > end for a, b in bs): msgs.append('A break must be inside the shift.')
    bs.sort()
    if any(y[0] < x[1] for x, y in zip(bs, bs[1:])): msgs.append('Breaks must not overlap.')
    return msgs

# ---- D74: where split suggestions are shown ---------------------------------------------------------------
def visible_split_suggestions(D, suggestions, base=None):
    """D74 (25.8): every valid split stays in the Operation drawer; the Planning Workspace list and badge show it only when the
       batch is Late or At risk, or the split ends at least split_show_gain_min earlier (default 60). Material splits (R32) are always shown."""
    S = D['settings']; show_min = float(S.get('split_show_gain_min', 60))
    Dd, mach0, _, jobs0 = base or plan(D)
    rows = {r['job']: r for r in summarize(D, mach0, jobs0)}
    out = []
    for x in suggestions:
        r = rows[x['line']]
        if r['late_days'] > 0: why = 'batch is late'
        elif r['at_risk']: why = 'batch is at risk'
        elif x['gain_min'] >= show_min: why = 'gain of %d minutes or more' % show_min
        else: why = ''
        y = dict(x); y['shown_in_workspace'] = bool(why); y['reason'] = why or 'drawer only (on track, small gain)'
        out.append(y)
    return out

# ---- D75: batches off the constraint path are placed backward from due date minus buffers ---------------
def rope_plan(D):
    """D75 (26.5): the planned start of each batch is the latest start that still ends it by the due date minus the shipping buffer
       (gate from rope_gates), never before its planned release date. Returns the plan made with those gates and the release dates."""
    base = plan(D)
    gates, rel = rope_gates(D, base)
    res = plan(D, not_before=gates)
    return res, gates, rel

def report(path):
    D, m, po, jobs = plan(path)
    sugg = suggest_splits(D, base=(D, m, po, jobs)); vis = visible_split_suggestions(D, sugg, base=(D, m, po, jobs))
    print('D74: %d split suggestions, %d shown in the Planning Workspace' % (len(vis), sum(1 for x in vis if x['shown_in_workspace'])))
    for x in vis: print('  %-16s op %-3s gain %5d min  shown=%-5s %s' % (x['line'], x['op'], x['gain_min'], x['shown_in_workspace'], x['reason']))
    (D2, m2, po2, jobs2), gates, rel = rope_plan(D)
    s0 = {r['job']: r for r in summarize(D, m, jobs)}; s2 = {r['job']: r for r in summarize(D2, m2, jobs2)}
    print('D75: planned starts moved backward from the due date (minutes after Mon 14-Dec 00:00)')
    for k in sorted(s2):
        print('  %-16s forward start %-18s rope start %-18s finish %s late_days %s' % (k, fmt(s0[k]['first_start']), fmt(s2[k]['first_start']), s2[k]['finish'], s2[k]['late_days']))

if __name__ == '__main__':
    path = sys.argv[1]
    if '--report' in sys.argv: report(path); sys.exit(0)
    D, machines, pools, jobs = plan(path)
    for r in summarize(D, machines, jobs): print(r)
    print(plan_run(D, 'base'))
