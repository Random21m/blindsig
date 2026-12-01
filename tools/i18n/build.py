import json, re, sys, os
bad = 0
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', '..', 'public', 'i18n')
with open(os.path.join(HERE, 'en.json'), encoding='utf-8') as f:
    en = json.load(f)
os.makedirs(OUT, exist_ok=True)
for f in sorted(os.listdir(os.path.join(HERE, 'tr'))):
    if not f.endswith('.tsv'): continue
    code = f.split('.')[0]; d = {}; probs = []
    with open(os.path.join(HERE, 'tr', f), encoding='utf-8') as fh:
        for ln in fh:
            ln = ln.rstrip('\r\n')  # CRLF-safe
            if not ln.strip(): continue
            i, _, txt = ln.partition('\t'); i = int(i)
            src = en[i]
            if set(re.findall(r'\{\d\}', src)) != set(re.findall(r'\{\d\}', txt)): probs.append((i, src, txt))
            if src.startswith(('✓', '·')) and not txt.startswith(src[0]): probs.append((i, 'prefix', txt))
            d[src] = txt
    missing = [i for i, k in enumerate(en) if i and k not in d]
    with open(os.path.join(OUT, f'{code}.json'), 'w', encoding='utf-8') as out:
        json.dump(d, out, ensure_ascii=False, separators=(',', ':'))
    print(code, len(d), 'missing', missing[:10], 'problems', probs[:5])
    bad += len(probs)
# a placeholder ({0}) or prefix that doesn't match en.json would show up in the app, so fail the build
if bad:
    sys.exit(f'{bad} translation problem(s), see above')
