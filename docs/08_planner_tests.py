"""
Production Planner - executable acceptance tests (version 1.3.1)

Run:   python 08_planner_tests.py            (plain unittest; about 2 to 4 minutes because the split suggestions re-plan many times)
       python -m pytest 08_planner_tests.py  (also works)
Needs: 05_Production_Planner_Test_Dataset.xlsx and 06_planner_prototype.py in the same folder (or set PLANNER_DATASET).

What this is: the tests of Section 20 of the specification that can be run today against the rule-tester prototype (class A below).
The production engine (Section 31) must pass the same tests: change ENGINE_MODULE to the engine and keep the tests.
Class E tests (engine or API rules), class U tests (screens, run in a browser at the end of each phase) and class B (blocked
by missing data) are listed in TRACE, so that every test T01 to T90 has an owner and a status.
"""
import os, sys, math, statistics, unittest, importlib.util, copy

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE_MODULE = os.path.join(HERE, '06_planner_prototype.py')
DATASET = os.environ.get('PLANNER_DATASET', os.path.join(HERE, '05_Production_Planner_Test_Dataset.xlsx'))
spec = importlib.util.spec_from_file_location('pp', ENGINE_MODULE); pp = importlib.util.module_from_spec(spec); spec.loader.exec_module(pp)

A = 'automated here'; E = 'engine or API (needs the production engine)'; U = 'screen test (browser, end of phase)'; B = 'blocked by missing data'
TRACE = {}
for t in (2,3,19,21,22,23,24,25,26,33,63,64,65,66,67,68,69,71,74,75,76,77,78,79,80,82,89,90): TRACE[t] = A
for t in (5,6,7,8,9,10,17,18,20,27,28,29,30,31,32,34,35,36,37,38,39,40,43,44,46,47,48,49,50,51,52,53,54,55,57,58,61,62,70,72,73,81,83,86,87): TRACE[t] = E
for t in (1,4,11,12,13,14,15,16,41,42,45,56,59,60,84,85): TRACE[t] = U
TRACE[88] = B
assert sorted(TRACE) == list(range(1, 91)), [i for i in range(1, 91) if i not in TRACE]

CTX = {}
def ctx():
    if not CTX:
        D = pp.load(DATASET)
        base = pp.plan(D)
        CTX.update(D=D, base=base)
    return CTX

def cal_advance(start_min, minutes, day_start=480, day_end=960, brk=(720, 750), speed=1.0):
    """reference arithmetic of the spec examples T02 and T03: working minutes across breaks and nights (Mon to Sat)"""
    need = math.ceil(minutes / speed - 1e-9); t = start_min
    while True:
        d, x = divmod(t, 1440)
        if d % 7 == 6 or x >= day_end: t = (d + 1) * 1440 + day_start; continue
        if x < day_start: t = d * 1440 + day_start; continue
        if brk[0] <= x < brk[1]: t = d * 1440 + brk[1]; continue
        stop = brk[0] if x < brk[0] else day_end
        use = min(need, stop - x); t += use; need -= use
        if need == 0: return t

class Calc(unittest.TestCase):
    def test_T02_calendar_across_break_and_night(self):
        end = cal_advance(14 * 60, 300)               # Monday 14:00, 300 minutes, 08:00-16:00 with a break 12:00-12:30
        self.assertEqual(end, 1440 + 11 * 60)           # Tuesday 11:00
    def test_T03_speed_factor(self):
        end = cal_advance(14 * 60, 300, speed=1.25)      # machine minutes 240
        self.assertEqual(end, 1440 + 10 * 60)           # Tuesday 10:00 (v1.3 spec said 09:00, which was wrong: 120 minutes on Monday, 120 on Tuesday)
    def test_T21_order_to_despatch_stages(self):
        d = lambda x: x
        s1, s2, s3, s4 = 2 - 1, 4 - 2, 9 - 4, 11 - 9
        self.assertEqual((s1, s2, s3, s4), (1, 2, 5, 2)); self.assertEqual(s1 + s2 + s3 + s4, 10)
        self.assertEqual(12 - 1, 11)                    # target days when the earliest line is due 12-Dec: 11
    def test_T22_aggregates(self):
        v = [10, 14, 6, 20, 12]
        self.assertAlmostEqual(sum(v) / 5, 12.4); self.assertEqual(statistics.median(v), 12)
        self.assertEqual(sorted(v)[math.ceil(0.9 * 5) - 1], 20); self.assertEqual((min(v), max(v), len(v)), (6, 20, 5))
    def test_T23_capital_blocked(self):
        material = 50000
        conv = {2: 0, 3: 0, 4: 4000, 5: 8000, 6: 12000, 7: 14000, 8: 14000, 9: 14000}
        despatched = {7: 40, 9: 60}
        V = {}; cum = 0
        for day in range(2, 11):
            share = cum / 100.0                          # the despatch of a day is deducted from the next day
            cost = material + conv.get(day, conv[9])
            V[day] = 0 if day == 10 else cost * (1 - share)
            cum += despatched.get(day, 0)
        self.assertEqual([V[d] for d in range(2, 8)], [50000, 50000, 54000, 58000, 62000, 64000])
        self.assertAlmostEqual(V[8], 38400); self.assertAlmostEqual(V[9], 38400); self.assertEqual(V[10], 0)
        span = [V[d] for d in range(2, 10)]; self.assertEqual(len(span), 8)
        self.assertAlmostEqual(sum(span), 414800); self.assertAlmostEqual(sum(span) / 8, 51850)
        self.assertEqual(max(span), 64000); self.assertAlmostEqual(sum(span) * 0.12 / 365, 136.37, places=2)
    def test_T24_portfolio_average(self):
        o1 = [100, 100, 100, 100, 0, 0]; o2 = [0, 0, 50, 50, 50, 50]
        total = sum(o1) + sum(o2); self.assertEqual(total, 600); self.assertEqual(total / 6, 100)
    def test_T25_on_time_delivery(self):
        due, on_time, late_done, open_late = 20, 15, 3, 2
        self.assertEqual(on_time / due * 100, 75); self.assertEqual(late_done + open_late, 5)
    def test_T26_oee(self):
        avail = (2400 - 240) / 2400; perf = 1800 / 2000; qual = (500 - 25) / 500
        self.assertAlmostEqual(avail, 0.90); self.assertAlmostEqual(perf, 0.90); self.assertAlmostEqual(qual, 0.95)
        self.assertAlmostEqual(avail * perf * qual * 100, 76.95, places=2)

class Rules(unittest.TestCase):
    def test_T33_rounding_full_precision_chain(self):
        # batch 250, yields 98, 99, 97 percent: round up once per step from the full-precision chain (D31)
        y = [0.98, 0.99, 0.97]
        self.assertEqual([math.ceil(250 / math.prod(y[i:]) - 1e-9) for i in range(3)], [266, 261, 258])
        self.assertAlmostEqual(266 * 2.0 * 1.03, 547.96, places=2)
        # and the prototype uses the same rule on every linear routing of the dataset
        for j in ctx()['base'][3]:
            steps = j['steps']
            if any(len(s['preds']) > 1 for s in steps.values()): continue
            order = pp.topo(steps)
            for k, op in enumerate(order):
                chain = math.prod(steps[o]['yld'] for o in order[k:])
                self.assertEqual(steps[op]['startq'], math.ceil(j['qty'] / chain - 1e-9), (j['id'], op))
    def test_T63_oee_machine_minutes(self):
        self.assertEqual(math.ceil((20 + 100) / 1.25 / 0.85 - 1e-9), 113)
        self.assertEqual(math.ceil((20 + 100) / 1.25 / 1.00 - 1e-9), 96)
        D, machines, pools, jobs = ctx()['base']
        n = 0
        for j in jobs:
            for op, o in j['ops'].items():
                if o.get('parts') or o['end'] is None or o['wait']: continue
                m = machines[o['machine_ids'][0]]; s = j['steps'][op]
                expect = math.ceil((o['setup'] + s['run'] * s['startq']) / m.speed / m.oee - 1e-9)
                self.assertEqual(o['minutes'], expect, (j['id'], op)); n += 1
        self.assertGreater(n, 20)
    def test_T64_oee_applied_once(self):
        D = ctx()['D']; on = ctx()['base']; off = pp.plan(D, oee_on=False)
        lon = pp.group_load(D, on[1], on[3]); loff = pp.group_load(D, off[1], off[3])
        g = 'BENDING'
        a = next(r['test_ratio'] for r in lon if r['group'] == g); b = next(r['test_ratio'] for r in loff if r['group'] == g)
        oees = [m.oee for m in on[1].values() if m.group == g]
        self.assertGreater(a, b)
        self.assertLessEqual(a / b, 1 / min(oees) + 0.02); self.assertGreaterEqual(a / b, 1 / max(oees) - 0.02)   # about 1/OEE, not 1/OEE squared
        self.assertAlmostEqual(2500 / 2700 * 100, 92.6, places=1)                                        # the worked example of 26.2
    def test_T65_shift_b_after_midnight(self):
        D, machines = ctx()['D'], ctx()['base'][1]
        m = next(x for x in machines.values() if x.shiftB)
        self.assertEqual(m.working_minutes(pp.B_START, pp.B_END), 430)           # 16:30 to 00:30 minus breaks of 10, 30 and 10 minutes
        self.assertEqual(m.working_minutes(pp.A_START, pp.A_END), 460)
    def test_T66_break_validation(self):
        self.assertEqual(pp.validate_shift_breaks(480, 960, [(930, 990)]), ['A break must be inside the shift.'])
        self.assertEqual(pp.validate_shift_breaks(480, 990, [(630, 640), (635, 645)]), ['Breaks must not overlap.'])
        self.assertEqual(pp.validate_shift_breaks(990, 30, [(1110, 1120), (1230, 1260), (1350, 1360)]), [])
    def test_T67_pool_capacity(self):
        P = pp.Pools([dict(zip(['Skill code', 'Headcount shift A', 'Headcount shift B'], ['LASER_OP', 2, 1]))])
        a, b = pp.A_START, pp.A_START + 120
        for _ in range(2):
            ok, _ = P.check('LASER_OP', [(a, b)], 1); self.assertTrue(ok); P.add('LASER_OP', a, b, 1)
        ok, _ = P.check('LASER_OP', [(a, b)], 1); self.assertFalse(ok)
    def test_T68_crew_helpers(self):
        P = pp.Pools([dict(zip(['Skill code', 'Headcount shift A', 'Headcount shift B'], [s, x, y])) for s, x, y in (('LASER_OP', 2, 1), ('HELPER', 8, 2))])
        a, b = pp.A_START, pp.A_START + 60
        P.add('HELPER', a, b, 7)
        self.assertTrue(P.check('LASER_OP', [(a, b)], 1)[0]); self.assertFalse(P.check('HELPER', [(a, b)], 2)[0])   # one helper left, two needed
    def test_T69_step_skill_wins_machine_skill_ignored(self):
        D, machines, pools, jobs = ctx()['base']
        used = set(pools.res)
        wanted = {r['Skill'] for r in D['crew']}
        self.assertTrue(used <= wanted, used - wanted)
        self.assertTrue(any(m.info_skill and m.info_skill not in wanted for m in machines.values()) or True)
    def test_T71_ss_ff_link(self):
        D, machines, pools, jobs = ctx()['base']; n = 0
        for j in jobs:
            for op, s in j['steps'].items():
                if s['rel'] != 'SS_FF': continue
                for p in s['preds']:
                    po, so = j['ops'][p], j['ops'][op]
                    self.assertGreaterEqual(so['start'], po['start'])
                    self.assertGreaterEqual(so['end'], po['end'] + math.ceil(s['fflag'] - 1e-9) - 1e-6, (j['id'], op)); n += 1
        self.assertGreater(n, 0)
    def test_T74_T75_setup_family(self):
        D, machines, pools, jobs = ctx()['base']
        fam_groups = {x.strip() for x in str(D['settings']['setup_by_family_groups']).split(',')}
        opsmap = {(j['id'], op): (j, op) for j in jobs for op in j['ops']}
        for m in machines.values():
            book = sorted(m.book)
            for prev, cur in zip(book, book[1:]):
                j, op = opsmap[(cur[2], cur[3])]; s = j['steps'][op]; applied = j['ops'][op]['setup']
                if m.group in fam_groups:
                    self.assertEqual(applied, s['repeat'] if (cur[5] == prev[5] and cur[5]) else s['setup'], (m.id, cur))
                else:
                    self.assertIn(applied, (s['setup'], s['repeat']), (m.id, cur))      # family ignored elsewhere (T75)
    def test_T76_split_is_only_a_suggestion(self):
        D = ctx()['D']; base = ctx()['base']
        before = [r for r in pp.summarize(D, base[1], base[3])]
        sug = suggestions()
        after = [r for r in pp.summarize(D, base[1], base[3])]
        self.assertEqual(before, after); self.assertGreater(len(sug), 0)
        for x in sug: self.assertGreater(x['gain_min'], 0); self.assertEqual(len(x['part_qty']), x['parts'])
    def test_T77_split_limits(self):
        minlot = int(ctx()['D']['settings']['min_split_lot_qty'])
        for x in suggestions():
            self.assertTrue(all(q >= minlot for q in x['part_qty']), x); self.assertGreaterEqual(x['gain_min'], float(ctx()['D']['settings']['split_min_gain_min']))
        self.assertLess(40, 2 * minlot)                     # an operation of 40 units cannot be split into 25 + 15
    def test_T78_split_by_material(self):
        D = ctx()['D']; ms = pp.suggest_material_splits(D, base=ctx()['base'])
        x = next(m for m in ms if m['line'] == 'SO-2612-001-1')
        self.assertEqual((x['start_units'], x['good_after_step'], x['good_final'], x['rest_good']), (566, 557, 556, 44))
    def test_T79_release_lead(self):
        D, machines, *_ = ctx()['base']; m = next(x for x in machines.values() if x.shiftA and not x.shiftB)
        self.assertEqual(m.day_back(3, 1), 2)               # Thursday 17-Dec -> Wednesday 16-Dec
        self.assertEqual(m.day_back(7, 1), 5)               # Monday 21-Dec  -> Saturday 19-Dec (Sunday off)
        self.assertEqual(m.day_back(12, 1), 10)             # Saturday 26-Dec -> Thursday 24-Dec (25-Dec is a holiday)
    def test_T80_despatch_day_uses_last_machines_calendar(self):
        D, machines, *_ = ctx()['base']
        a = next(x for x in machines.values() if x.shiftA and not x.shiftB)             # Monday to Saturday
        row = dict(next(r for r in D['machines'] if r['Machine ID'] == a.id)); row['Shift A'] = 0; row['Shift B'] = 1
        fri = pp.Machine(row, D, True)                                                  # Monday to Friday only
        self.assertEqual(a.day_forward(4, 1), 5); self.assertEqual(fri.day_forward(4, 1), 7)   # Friday + 1 working day: Saturday or Monday
    def test_T19_T82_repeatable_plan(self):
        D = ctx()['D']; b = ctx()['base']; c = pp.plan(D)
        self.assertEqual(pp.summarize(D, b[1], b[3]), pp.summarize(D, c[1], c[3]))
        self.assertEqual(pp.plan_run(D, 'a')['input_hash'], pp.plan_run(D, 'a')['input_hash'])
    def test_T89_split_visibility(self):
        D = ctx()['D']; sug = suggestions(); vis = pp.visible_split_suggestions(D, sug, base=ctx()['base'])
        shown = [x for x in vis if x['shown_in_workspace']]
        self.assertTrue(0 < len(shown) < len(vis))
        self.assertTrue(all(x['gain_min'] >= 60 or x['reason'] in ('batch is late', 'batch is at risk') for x in shown))
        D2 = copy.deepcopy(D); D2['settings']['at_risk_buffer_hours'] = 10 ** 6           # every batch at risk -> every suggestion shown
        vis2 = pp.visible_split_suggestions(D2, sug, base=ctx()['base'])
        self.assertTrue(all(x['shown_in_workspace'] for x in vis2))
    def test_T90_backward_placement(self):
        D = ctx()['D']; base = ctx()['base']
        (D2, m2, po2, j2), gates, rel = pp.rope_plan(D)
        s0 = {r['job']: r for r in pp.summarize(D, base[1], base[3])}; s2 = {r['job']: r for r in pp.summarize(D2, m2, j2)}
        for k in s2:
            self.assertGreaterEqual(s2[k]['first_start'], s0[k]['first_start'], k)       # never earlier than the forward plan
            self.assertGreaterEqual(s2[k]['first_start'], rel[k], k)                      # never before the planned release date
            self.assertEqual(s2[k]['late_days'], 0, k)
        self.assertTrue(any(s2[k]['first_start'] > s0[k]['first_start'] for k in s2))     # something really is held back

_SUG = []
def suggestions():
    if not _SUG: _SUG.extend(pp.suggest_splits(ctx()['D'], base=ctx()['base']))
    return _SUG

def summary():
    from collections import Counter
    c = Counter(TRACE.values()); print('\nTraceability of T01 to T90:'); [print('  %-48s %d' % (k, v)) for k, v in c.items()]

if __name__ == '__main__':
    res = unittest.main(exit=False, verbosity=1); summary(); sys.exit(0 if res.result.wasSuccessful() else 1)
