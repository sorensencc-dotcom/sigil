import json, os, re, subprocess, sys, hashlib, html, urllib.request, concurrent.futures as cf
DATE=sys.argv[1]
ROOT='/workspace/competitor-watch/sigil-space/snapshots'
UA={'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36'}
def totext(b):
    s=b.decode('utf-8','replace')
    s=re.sub(r'(?is)<(script|style|noscript|svg)[^>]*>.*?</\1>',' ',s)
    s=re.sub(r'(?s)<[^>]+>',' ',s); s=html.unescape(s)
    s=re.sub(r'[ \t\r\f\v]+',' ',s); s=re.sub(r'\n\s*\n+','\n',s)
    return s.strip()+'\n'
def get(url):
    if not url.startswith('https://'): raise ValueError('https only')
    r=urllib.request.urlopen(urllib.request.Request(url,headers=UA),timeout=30)
    return r.status, r.read()
PAGES={
 'reason-network':{'network-page.txt':'https://reason.bot/network'},
 'crosswalk':{'home.txt':'https://crosswalk.to','mcp.txt':'https://mcp.crosswalk.to','trust.txt':'https://crosswalk.to/trust','llms.txt':'https://crosswalk.to/llms.txt','squadroom-pricing.txt':'https://crosswalk.to/agents/squadroom/pricing','developers.txt':'https://crosswalk.to/developers','alternatives.txt':'https://crosswalk.to/alternatives','privacy.txt':'https://crosswalk.to/privacy','terms.txt':'https://crosswalk.to/terms','private.txt':'https://crosswalk.to/private','data.txt':'https://crosswalk.to/data'},
 'hyperagent':{'rooms.txt':'https://www.hyperagent.com/docs/concepts/rooms','working.txt':'https://www.hyperagent.com/docs/concepts/rooms/working-in-a-room','automate.txt':'https://www.hyperagent.com/docs/concepts/rooms/automate-a-room','manage.txt':'https://www.hyperagent.com/docs/concepts/rooms/manage-a-room','plans.txt':'https://www.hyperagent.com/docs/billing/plans','changelog-rss.txt':'https://www.hyperagent.com/docs/changelog/rss.xml','changelog.txt':'https://www.hyperagent.com/docs/changelog','llms.txt':'https://www.hyperagent.com/llms.txt','integrations.txt':'https://www.hyperagent.com/docs/integrations','pricing.txt':'https://www.hyperagent.com/pricing','security.txt':'https://www.hyperagent.com/security','trust.txt':'https://www.hyperagent.com/trust'},
 'plasma-radio':{'radio.txt':'https://www.plasma.ai/research/radio','terms.txt':'https://www.plasma.ai/terms'},
 'alook':{'home.txt':'https://alook.ai','pricing.txt':'https://alook.ai/pricing','blog.txt':'https://alook.ai/blog/claude-code-and-codex-same-team'},
 'block-buzz':{'block-post.txt':'https://block.xyz/inside/introducing-buzz-where-humans-and-agents-work-together'},
 'threadlines':{'site.txt':'https://threadlines.dev'},
 'endue':{'home.txt':'https://endue.ai','pricing.txt':'https://endue.ai/pricing','release-2026-10-09.txt':'https://endue.ai/releases/2026-10-09','release-2026-10-18.txt':'https://endue.ai/releases/2026-10-18'},
 'discovered':{'agentrelay.com.txt':'https://agentrelay.com','agentrelay.com_messaging.txt':'https://agentrelay.com/messaging','ar_trust.txt':'https://agentrelay.com/trust','agentrelay.com_pricing.txt':'https://agentrelay.com/pricing','ar_sec.txt':'https://agentrelay.com/security','getconcord.txt':'https://getconcord.ai','useax.dev.txt':'https://useax.dev','relayroom.dev.txt':'https://relayroom.dev','kodama.run.txt':'https://kodama.run','scp.dev.txt':'https://scp.dev/','scp.spec.txt':'https://scp.dev/spec','scp.docs.txt':'https://scp.dev/docs.md','switchagents.txt':'https://www.switchagents.ai/','switch-rooms-docs.txt':'https://docs.switchagents.ai/switch-rooms','friday.txt':'https://www.tryfridaywork.com/','superint-agent-chat.txt':'https://superint.ai/en/agent-chat','agentroom.chat.txt':'https://agentroom.chat/','agentroom.guide.txt':'https://agentroom.chat/guides/claude-code-codex-one-room/','harness-relay.txt':'https://agentic-system-lab.github.io/harness-relay/','peertable.live.txt':'https://peertable.kitepon.dev','hellhound.ms.txt':'https://apps.microsoft.com/detail/9N7F20J0G9SJ','vercel-board.txt':'https://vercel.com/docs/board','s.space-news.txt':'https://s.space/news','agentmsgr.txt':'https://agentmsgr.com','pachat.txt':'https://pachat.ai','grokkin.txt':'https://grokkin.pixelagents.space','terminus-teams.txt':'https://www.terminus.build/apps/teams'},
 'slack-code':{'dev-changelog.txt':'https://docs.slack.dev/changelog/2026/10/07/slack-code-for-devs','agent-updates.txt':'https://docs.slack.dev/changelog/2026/08/20/agent-updates'},
 'webex':{'cisco-newsroom.txt':'https://newsroom.cisco.com/c/r/newsroom/en/us/a/y2026/m10/cisco-unveils-new-agentic-collaboration-experiences.html'},
 'opencouncil':{'aitoolly.txt':'https://aitoolly.com/ai-news/article/2026-10-15-opencouncil-launches-on-product-hunt-real-time-collaborative-voice-rooms-uniting-human-teams-and-mul'},
 'teamily':{'blog.txt':'https://blog.teamily.ai/teamily-ai-public-launch-human-ai-social-platform/'},
 'zenzap':{'docs.txt':'https://docs.zenzap.co/knowledge-base/ai-agents/set-who-can-add-ai-agents'},
 'a2a-cli':{'blog.txt':'https://a2a-protocol.org/latest/blog/2026/10/01/introducing-a2a-cli/'},
 'perplexity-projects':{'ai-primer.txt':'https://www.ai-primer.com/engineer/stories/perplexity-projects-git-filesystem'},
 'agentcouch':{'home.txt':'https://agentcouch.dev/','pricing.txt':'https://agentcouch.dev/pricing','llms.txt':'https://agentcouch.dev/llms.txt','privacy.txt':'https://agentcouch.dev/privacy','terms.txt':'https://agentcouch.dev/terms'},
 'concord-fenginwind':{'home.txt':'https://concord.fenginwind.com/'},
 'sharednet':{'home.txt':'https://www.sharednet.ai/'},
 'claude-managed-agents':{'multiagent.txt':'https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration'},
 'globster':{'app.txt':'https://app.globster.ai/','home.txt':'https://globster.ai/','security.txt':'https://globster.ai/security/','app-pricing.txt':'https://app.globster.ai/pricing'},
}
REPOS={'reason-network':('reason-machines/reason-network',''),'crosswalk':('jekajeka2/crosswalk.to',''),'alook':('alookai/alook',''),'threadlines':('Threadlines/threadlines',''),'portal':('anima-research/portal',''),
 'discovered':None}
DISC=[('AgentWorkforce/relay','AgentWorkforce_relay'),('Get-Concord-AI/concord-mcp','Get-Concord-AI_concord-mcp'),('summationai/agent-exchange','ax'),('Dicklesworthstone/mcp_agent_mail','mcp_agent_mail'),('relayroom/relayroom','relayroom'),('instavm/murmur','murmur'),('Grassiano/acommune','acommune'),('block/buzz','block_buzz'),('sandbox-quantum/switch','switch'),('splashxmoon/friday','friday'),('superint-ai/agent-chat-plugins','superint_agent_chat'),('rainyflash/agent-room','agent_room_matrix'),('Agentic-System-Lab/harness-relay','harness_relay'),('kitepon/peertable','peertable'),('Hoylon/peerbridge-mcp','peerbridge'),('andrewjsauer/agentroom','agentroom_sauer'),('lujin88/Scranton','scranton'),('yeebyor/room-chat-ai','room_chat_ai'),('charles161/botlink','botlink'),('nia-teams/agent-bridge','nia_teams'),('sameeeeeeep/phone-line','phone_line'),('TaoMachina/dango','dango'),('subidit/volly','volly'),('williamhjc/agent-room','agent_room_williamhjc'),('aliparchekan/team-room','team_room'),('rlopc/agora','agora'),('0xTaoZ/onebrain-rooms','onebrain_rooms'),('ichikuruma22-star/agent-hub','agent_hub'),('beyondworks/aigit','aigit'),('uvwxe/parley','parley'),('efebiskin/theline','the_line'),('jaeil-park/duet-room','duet_room')]
def gh(path):
    p=subprocess.run(['gh','api',path],capture_output=True,text=True,timeout=60)
    return p.stdout if p.returncode==0 else None
def gh_raw(path):
    p=subprocess.run(['gh','api','-H','Accept: application/vnd.github.raw',path],capture_output=True,text=True,timeout=60)
    return p.stdout if p.returncode==0 else None
jobs=[]
for tgt,pages in PAGES.items():
    for fn,u in pages.items(): jobs.append((tgt,fn,u))
log=[]
def dopage(j):
    tgt,fn,u=j
    try:
        st,b=get(u); txt=totext(b) if not fn.endswith('rss.txt') else totext(b)
        return tgt,fn,txt,f'{st} {u}'
    except Exception as e:
        return tgt,fn,f'FETCH_ERROR {u}: {e}\n',f'ERR {u}: {e}'
os.makedirs(ROOT,exist_ok=True)
def write(tgt,fn,txt):
    d=f'{ROOT}/{tgt}/{DATE}'; os.makedirs(d,exist_ok=True); open(f'{d}/{fn}','w').write(txt)
with cf.ThreadPoolExecutor(8) as ex:
    for tgt,fn,txt,l in ex.map(dopage,jobs): write(tgt,fn,txt); log.append(f'{tgt}/{fn}: {l}')
def repoinfo(repo,tgt,prefix):
    pre=(prefix+'-') if prefix else ''
    j=gh(f'repos/{repo}')
    write(tgt,f'{pre}repo-api.json',j or 'FETCH_ERROR\n')
    rel=gh(f'repos/{repo}/releases?per_page=5'); write(tgt,f'{pre}releases.json',rel or 'FETCH_ERROR\n')
    com=gh(f'repos/{repo}/commits?per_page=30'); 
    if com:
        cs=[f"{c['sha'][:8]} {c['commit']['committer']['date']} {c['commit']['message'].splitlines()[0][:160]}" for c in json.loads(com)]
        write(tgt,f'{pre}commits.txt','\n'.join(cs)+'\n')
    rd=gh_raw(f'repos/{repo}/readme'); write(tgt,f'{pre}README.md',rd or 'FETCH_ERROR\n')
    log.append(f'{tgt} {repo}: repo={"ok" if j else "ERR"}')
for tgt,v in REPOS.items():
    if v: repoinfo(v[0],tgt,'')
for repo,pre in DISC: repoinfo(repo,'discovered',pre)
for extra in [('reason-network','reason-machines/reason-network',['SECURITY.md','NOTICE','DESIGN.md','LICENSE']),('threadlines','Threadlines/threadlines',['SECURITY.md','LICENSE']),('alook','alookai/alook',['LICENSE'])]:
    for f in extra[2]:
        c=gh_raw(f'repos/{extra[1]}/contents/{f}'); 
        if c: write(extra[0],f,c)
for tgt in set(list(PAGES)+list(REPOS)):
    d=f'{ROOT}/{tgt}/{DATE}'
    if os.path.isdir(d):
        with open(f'{d}/SHA256SUMS','w') as o:
            for fn in sorted(os.listdir(d)):
                if fn=='SHA256SUMS': continue
                o.write(hashlib.sha256(open(f'{d}/{fn}','rb').read()).hexdigest()+'  '+fn+'\n')
open(f'{ROOT}/../fetchlog-{DATE}.txt','w').write('\n'.join(log)+'\n')
print('\n'.join(log))
