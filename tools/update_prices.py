"""Monthly: fetch average US grocery prices from the Bureau of Labor Statistics and write prices.json.
Run by .github/workflows/prices.yml on GitHub. The app reads prices.json when it opens."""
import json, urllib.request, datetime
ITEMS = '701111,701312,701322,702111,702212,703112,703432,703511,703613,704111,704312,706111,706212,708111,709112,FJ1101,710212,FS1101,711211,711311,711412,711415,712112,712211,712311,FL2101,715211,717311,FF1101,FJ4101,FD3101'.split(',')
AREAS = ['0000', '0100', '0200', '0300', '0400']   # US, Northeast, Midwest, South, West
MONTHS = 'January February March April May June July August September October November December'.split()
best, newest = {}, ''
for area in AREAS:
    ids = ['APU' + area + i for i in ITEMS]
    for k in range(0, len(ids), 25):
        req = urllib.request.Request('https://api.bls.gov/publicAPI/v1/timeseries/data/',
                                     data=json.dumps({'seriesid': ids[k:k + 25]}).encode(),
                                     headers={'Content-Type': 'application/json', 'User-Agent': 'recipe-box-price-update'})
        for s in json.load(urllib.request.urlopen(req, timeout=60)).get('Results', {}).get('series', []):
            d = [x for x in s.get('data', []) if x['value'] not in ('-', '')]
            if not d or int(d[0]['year']) < datetime.date.today().year - 1:
                continue
            best.setdefault(s['seriesID'][7:], [0] * 5)[AREAS.index(area)] = round(float(d[0]['value']), 2)
            if area == '0000':
                newest = max(newest, d[0]['year'] + d[0]['period'])
if len(best) < 20 or not newest:
    raise SystemExit('Too few prices came back; keeping the old list.')
date = MONTHS[int(newest[5:]) - 1] + ' ' + newest[:4]
json.dump({'date': date, 'table': best}, open('prices.json', 'w'), separators=(',', ':'))
print('prices.json:', date, len(best), 'foods')
