"""Draws the prototype plan as a Gantt picture. Usage: python make_gantt.py dataset.xlsx base.png rope.png"""
import sys, importlib.util
import matplotlib; matplotlib.use('Agg')
import matplotlib.pyplot as plt
spec=importlib.util.spec_from_file_location('pp','06_planner_prototype.py'); pp=importlib.util.module_from_spec(spec); spec.loader.exec_module(pp)
COL={'TR-ROOF-050':'#4e79a7','SILO-WP-150':'#f28e2b','SMC-PNL-800C':'#e15759','SMC-CT-100C':'#76b7b2','SMC-BRK-150':'#59a14f'}
def draw(plan_result,title,out,D,days=16):
    Dd,machines,pools,jobs=plan_result
    order=[r['Machine ID'] for r in D['machines']]
    fig,ax=plt.subplots(figsize=(19 if days<=16 else 24,8.2))
    hol=set(D['holidays'])
    for d in range(days):
        if d%7==6 or d in hol: ax.axvspan(d,d+1,color='#e6e6e6',zorder=0)
    for yi,mid in enumerate(order):
        m=machines[mid]
        for (s,e,job,op,prod,fam) in m.book:
            for a,b in m.segs:
                lo,hi=max(a,s),min(b,e)
                if hi>lo: ax.barh(yi,(hi-lo)/1440,left=lo/1440,height=0.62,color=COL.get(prod,'#999'),edgecolor='white',linewidth=0.4,zorder=3)
            if s/1440<days-1: ax.text(s/1440+0.005,yi,'%s op%s'%(job.split('-')[-1],op),fontsize=4.5,va='center',zorder=4)
    ax.set_yticks(range(len(order))); ax.set_yticklabels(order); ax.invert_yaxis(); ax.set_xlim(0,days-0.0)
    ax.set_xticks(range(days)); ax.set_xticklabels([(pp.BASE_DATE+pp.dt.timedelta(days=d)).strftime('%a\n%d-%b') for d in range(days)],fontsize=8)
    ax.grid(axis='x',color='#dddddd',linewidth=0.6,zorder=1); ax.set_title(title,fontsize=11)
    ax.legend(handles=[plt.Rectangle((0,0),1,1,color=c) for c in COL.values()],labels=list(COL),loc='upper right',ncol=5,fontsize=8)
    plt.tight_layout(); plt.savefig(out,dpi=110); plt.close()
if __name__=='__main__':
    path,out1,out2=sys.argv[1:4]
    D=pp.load(path)
    base=pp.plan(D)
    draw(base,'Prototype plan v1.3.1, 14-Dec to 29-Dec-2026 (grey = Sunday and plant holiday 25-Dec; OEE once, SS_FF, setup family, no automatic splits)',out1,D)
    res,gates,rel=pp.rope_plan(D)
    draw(res,'Prototype plan with the rope (D75): batches off the constraint path are placed backward from the due date minus buffers (14-Dec to 04-Jan-2027)',out2,D,days=22)
