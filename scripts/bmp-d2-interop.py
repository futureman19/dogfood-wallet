"""Direct offline D2 -> C2/C4 probe. From Dogfood root, with dependencies installed:
../../../bmp/poc/.venv/Scripts/python.exe -B scripts/bmp-d2-interop.py ../../../bmp --scratch "$TMPDIR"
Use the BMP venv's bin/python on POSIX. Supply an existing private scratch directory.
No receiver BEEF fixture is used; only the independent synthetic headers and terms are read.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('bmp', type=Path)
    ap.add_argument('--scratch', required=True, type=Path)
    args = ap.parse_args()
    sys.dont_write_bytecode = True
    poc = args.bmp.resolve(strict=True) / 'poc'
    sys.path.insert(0, str(poc))
    from agent.codec import decode
    from agent_evidence.evaluator import atomic, evaluate
    from agent_payment.shape import golden_agreement, verify
    from svcode.spv import HeaderStore

    v = json.loads((ROOT / 'testdata/bmp-agent/positive.json').read_bytes())
    pay_by = decode(bytes.fromhex(v['cases']['offer']['envelopeHex']), now=v['now']).payload['body']['terms']['payBy']
    positive = json.loads((ROOT / 'testdata/bmp-payment-positive.json').read_bytes())['cases'][0]
    chain = json.loads((poc / 'vectors/agent_evidence/scenarios.json').read_bytes())
    headers = [bytes.fromhex(chain['headers'][k]) for k in chain['chains']['original']]
    store = HeaderStore([(headers[0], chain['anchor_height'])], pow_limit=int(chain['pow_limit_hex'], 16))
    store.add_many(headers[1:])
    a = golden_agreement()
    print('BMP:', poc, subprocess.check_output(['git', '-C', str(poc), 'rev-parse', 'HEAD'], text=True).strip())
    with tempfile.TemporaryDirectory(dir=args.scratch.resolve(strict=True), prefix='d2-interop-') as tmp:
        env = dict(os.environ, TMPDIR=tmp, TMP=tmp, TEMP=tmp, DOGFOOD_WALLET_DIR=str(Path(tmp) / 'unused'))
        for mode, expected in [('missing', ('PENDING', 'missing-parent-proof')),
                               ('valid', ('CURRENT', 'zero-conf')),
                               ('missing-fee99', ('PENDING', 'missing-parent-proof')),
                               ('wrong-root', ('PENDING', 'verification-unavailable')),
                               ('wrong-height', ('CURRENT', 'zero-conf'))]:
            output = subprocess.check_output(['bun', '--no-install', 'scripts/bmp-d2-emit.ts', mode], cwd=ROOT, env=env)
            r = json.loads(output)
            body = decode(bytes.fromhex(r['envelopeHex']), now=v['now'] + 602, expected_action='PAYMENT').payload['body']
            wire = base64.b64decode(body['atomicBeef'], validate=True)
            raw = bytes.fromhex(r['rawTx'])
            check((body['atomicBeef'], body['txid'], r['status']) ==
                  (r['atomicBeef'], r['txid'], 'signed-not-broadcast'), 'envelope/result mismatch')
            bumps, entries = atomic(wire, body['txid'])
            parents = [e['raw'] for e in entries[:-1]]
            check(entries[-1]['raw'] == raw and (mode == 'missing-fee99' or raw.hex() == positive['raw']) and
                  [p.hex() for p in parents] == positive['parents'], 'unexpected payment/parents')
            check(verify(raw, parents, a, offer_hash=body['offerHash'], vout=body['vout'], payment_id=r['paymentId'])
                  == (r['paymentId'], 99 if mode == 'missing-fee99' else positive['fee']) == (r['paymentId'], r['feeSats']), 'C2 payment/fee')
            check([p['block_height'] for p in bumps] == ([] if mode.startswith('missing') else [1 if mode == 'wrong-height' else 101]), 'BUMP heights')
            print(f"{mode}: C2 OK {r['paymentId']} fee={r['feeSats']}; C4 atomic OK bytes={len(wire)} sha256={hashlib.sha256(wire).hexdigest()}")
            if mode == 'valid':
                late = evaluate(beef=wire, store=store, agreement=a, offer_hash=body['offerHash'], txid=body['txid'],
                                payment_id=r['paymentId'], vout=0, amount_sats=body['amountSats'], policy='zero-conf',
                                conflict_status='clear', arrival=pay_by + 1, pay_by=pay_by, assigned_raw=raw)
                check((late.status, late.reason) == ('LATE', 'late-first-qualification'), 'late evidence')
                print('  first qualified evidence at payBy + 1: LATE')
            for policy, wanted in [('zero-conf', expected), ('one-block', ('PENDING', 'missing-subject-proof'))]:
                result = evaluate(beef=wire, store=store, agreement=a, offer_hash=body['offerHash'], txid=body['txid'],
                                  payment_id=r['paymentId'], vout=body['vout'], amount_sats=body['amountSats'],
                                  policy=policy, conflict_status='clear', arrival=v['now'] + 602, pay_by=pay_by, assigned_raw=raw)
                check((result.status, result.reason) == wanted and result.depth is None, (mode, policy, result))
                support = result.record.support if result.record else ()
                if result.status == 'CURRENT':
                    check([(s.role, s.txid, s.height, s.root) for s in support] ==
                          [('parent', e['txid'], 101, headers[1][36:68].hex()) for e in entries[:-1]], 'header-backed parents')
                print(f'  {policy}: {result.status}/{result.reason}; parent heights={[s.height for s in support]}; subject depth={result.depth}')


if __name__ == '__main__':
    main()
