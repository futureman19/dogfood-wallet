"""Offline D3B receiver. Invoke the pinned BMP venv's python -IB THIS_SCRIPT
{qualify,authorize} --bmp CHECKOUT --db PRIVATE_RUN/provider.sqlite --trust SNAPSHOT.
Stdin UTF-8 JSON: {history:[{envelopeHex,receivedAt},...],rawTx,envelopeHex,receivedAt}.
History is provider ADVERTISE (optionally preceded by requester ADVERTISE), REQUEST,
OFFER, ACCEPT, ACCEPT_ACK; outer envelopeHex is the signed PAYMENT. All receipt
seconds are trusted local observations, NOT peer-supplied times. Repeat identical input
for authorize, after qualify CURRENT, immediately before DELIVER. Single controller,
serialized calls; db must be dedicated to this run in a private retained directory.
Trust file, from a separate controller channel, NOT the sender or a WoC response:
{network:'mainnet',observedAt,paymentTxid,fundingTxid,fundingVout,conflictStatus,
 anchorHeight,headers:[anchorHex,...connectedDescendantHex],tipHash}. Headers in
best-chain order to independently selected current tip (display hash); conflictStatus
is clear/conflicted/unavailable for that payment AND input. observedAt is the OLDEST
of these contemporaneous independent observations. Refresh both after qualification.
No network, signing or delivery. Stdout one JSON; require exit 0 AND authorized:true
from authorize for delivery. qualify never authorizes. Never reuse prior stdout.
"""
import argparse
import base64
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

PIN = 'a5a2509cac513935f830ea834e24aeeb60b1c860'
MAX_AGE = 60
LIMIT = 8 * 1024 * 1024


def need(ok, reason):
    if not ok:
        raise ValueError(reason)


def uint(v):
    return type(v) is int and 0 <= v <= 0xffffffff


def hexbytes(s):
    need(isinstance(s,str) and re.fullmatch('(?:[0-9a-f]{2})+',s), 'invalid-hex')
    return bytes.fromhex(s)


def load(stream):
    raw = stream.read(LIMIT+1)
    need(len(raw)<=LIMIT,'input-limit')
    def strict(pairs):
        obj = dict(pairs)
        need(len(obj)==len(pairs),'duplicate-field')
        return obj
    return json.loads(raw.decode('utf-8'),object_pairs_hook=strict)


def fresh(t, clock):
    now = clock()
    need(uint(now) and uint(t) and 0 <= now-t <= MAX_AGE, 'stale-or-future-snapshot')
    return now


def receive(stage, db, request, trust, clock, *, pow_limit=None):
    from agent.codec import decode
    from agent.links import check_links
    from agent_evidence.evaluator import atomic
    from agent_payment.shape import parse, verify
    from agent_state.store import Store, payment_terms, unique_ids
    from svcode.spv import HeaderStore, MAINNET_POW_LIMIT, bump_root

    need(stage in ('qualify','authorize'),'stage')
    need(set(request)=={'history','rawTx','envelopeHex','receivedAt'}, 'request-schema')
    need(set(trust)=={'network','observedAt','paymentTxid','fundingTxid','fundingVout','conflictStatus','anchorHeight','headers','tipHash'}, 'trust-schema')
    observed = trust['observedAt']; now = fresh(observed,clock)
    need(trust['network']=='mainnet' and trust['conflictStatus'] in ('clear','conflicted','unavailable'),'trust-policy')
    rows = request['history']; need(isinstance(rows,list) and len(rows) in (5,6),'history-shape')
    kinds = ['ADVERTISE']*(len(rows)-4)+['REQUEST','OFFER','ACCEPT','ACCEPT_ACK','PAYMENT']
    wires, msgs, times, lookup = [], [], [], {}; req = None
    for row, kind in zip([*rows, {k:request[k] for k in ('receivedAt','envelopeHex')}],kinds):
        need(set(row)=={'receivedAt','envelopeHex'},'history-schema')
        at = row['receivedAt']
        need(uint(at) and (not times or at>=times[-1]) and at<=now,'receipt-time')
        wire = hexbytes(row['envelopeHex']); msg = decode(wire,expected_action=kind,now=at)
        if kind=='REQUEST': req=msg
        if req is not None: check_links(msg,req,lookup,now=at)
        lookup[msg.digest]=msg; wires.append(wire); msgs.append(msg); times.append(at)
    unique_ids(msgs)
    if len(rows)==6:
        need(msgs[0].digest==req.payload['body']['requesterAdvertisementHash'],'requester-ad')
    ad,req,offer,accept,ack,payment=msgs[-6:]; body=payment.payload['body']; terms=offer.payload['body']['terms']
    need(terms['paymentAddress']==offer.payload['from']['address'] and terms['confirmationPolicy']=='zero-conf' and terms['priceSats']==1000,'offer-terms')
    need(body['txid']==trust['paymentTxid'] and body['vout']==0,'payment-binding')
    need(times[-1]<=observed and times[-1]<=terms['payBy'] and now<=terms['deliverBy'],'deadline')
    raw=hexbytes(request['rawTx']); beef=base64.b64decode(body['atomicBeef'],validate=True)
    bumps, entries=atomic(beef,body['txid']); tx=parse(raw)
    need(len(entries)==2 and entries[-1]['raw']==raw and len(tx['inputs'])==1 and len(tx['outputs'])==2,'payment-shape')
    parent=entries[0]; op=tx['inputs'][0]['outpoint']; pid=body['txid']+'.0'
    need(parent['txid']==op[:32][::-1].hex()==trust['fundingTxid'] and uint(trust['fundingVout']) and int.from_bytes(op[32:],'little')==trust['fundingVout'],'funding-binding')
    headers=trust['headers']; height=trust['anchorHeight']
    need(uint(height) and isinstance(headers,list) and 1<=len(headers)<=4096,'header-chain')
    chain=[hexbytes(h) for h in headers]; need(all(len(h)==80 for h in chain),'header-size')
    store=HeaderStore([(chain[0],height)],pow_limit=MAINNET_POW_LIMIT if pow_limit is None else pow_limit)
    for i,h in enumerate(chain[1:],1):
        info=store.add(h); need(info and info['height']==height+i,'disconnected-header')
    need(store.best_tip()['hash']==trust['tipHash'],'tip-binding')
    # C4 intentionally locates roots independent of the BUMP's height hint.
    # D3B additionally requires the parent BUMP's stated height to be correct.
    index=parent['bump_index']
    if index is not None:
        b=bumps[index]; support=store.get_by_root(bump_root(b,parent['txid']))
        if support and support['height']!=b['block_height']:
            return dict(status='INVALID',reason='parent-proof-height',authorized=False)
    need(entries[-1]['bump_index'] is None,'expected-unconfirmed-subject')
    need(stage=='qualify' or db.is_file(),'no-qualification')
    with Store(db) as ledger:
        # Single-use run slot also binds receive times and the PAYMENT signature,
        # neither of which is retained in full by the upstream C5 ledger.
        transcript=sha256(json.dumps(request,sort_keys=True,separators=(',',':')).encode()).digest()
        with closing(sqlite3.connect(db)) as conn, conn:
            if stage=='qualify':
                conn.execute('CREATE TABLE IF NOT EXISTS d3b_transcript(slot INTEGER PRIMARY KEY CHECK(slot=1), digest BLOB NOT NULL)')
                conn.execute('INSERT INTO d3b_transcript VALUES(1,?)',(transcript,))
            else:
                need(conn.execute('SELECT digest FROM d3b_transcript WHERE slot=1').fetchone()==(transcript,), 'transcript-mismatch')
        thread=req.payload['threadId']; existing=ledger.get(thread)
        if stage=='qualify':
            need(existing is None,'already-assigned')
            row=ledger.accept(*wires[-6:-2],now=times[-3]); ledger.ack(wires[-2],now=times[-2])
        else:
            row=existing
            need(row and (row.ad,row.request,row.offer,row.accept,row.ack)==tuple(wires[-6:-1]) and row.raw==raw and row.payment_id==pid and (row.accepted_at,row.acknowledged_at)==tuple(times[-3:-1]), 'assignment-mismatch')
        agreement,_=payment_terms(row,[ad,req,offer,accept]); parents=[parent['raw']]
        need(verify(raw,parents,agreement,offer_hash=body['offerHash'],vout=0,payment_id=pid)==(pid,100),'c2-fee')
        opts=dict(headers=store,conflict_status=trust['conflictStatus'],now=fresh(observed,clock))
        if stage=='qualify':
            ledger.assign(thread,offer.digest,accept.digest,raw=raw,parents=parents,vout=0,payment_id=pid,now=times[-1])
            result=ledger.submit_evidence(thread,beef,**opts)
        else:
            prior=ledger.evidence_history(thread)
            need(prior and prior[0].status=='CURRENT' and prior[0].reason=='zero-conf' and prior[0].beef==beef,'no-current-qualification')
            need(observed>prior[-1].checked_at,'new-controller-snapshot-required')
            result=ledger.authorize_delivery(thread,**opts)
    final=fresh(observed,clock); need(now<=opts['now']<=final<=terms['deliverBy'],'delivery-expired')
    return dict(status=result.status,reason=result.reason,authorized=bool(result.authorized and result.reason=='zero-conf'),revision=result.revision,paymentId=pid,feeSats=100,parentHeight=next((s.height for s in result.record.support if s.role=='parent'),None) if result.status=='CURRENT' else None,checkedAt=result.checked_at)


def main():
    ap=argparse.ArgumentParser(description=__doc__); ap.add_argument('stage',choices=['qualify','authorize'])
    for name in ('bmp','db','trust'): ap.add_argument('--'+name,type=Path,required=True)
    args=ap.parse_args(); sys.dont_write_bytecode=True
    try:
        git=['git','--no-optional-locks','-C',str(args.bmp)]
        need(subprocess.check_output(git+['rev-parse','HEAD']).decode().strip()==PIN,'bmp-pin')
        need(not subprocess.check_output(git+['status','--porcelain','--untracked-files=all','--','poc']), 'bmp-dirty')
        sys.path.insert(0,str(args.bmp.resolve(strict=True)/'poc'))
        with args.trust.open('rb') as f: trust=load(f)
        result=receive(args.stage,args.db,load(sys.stdin.buffer),trust,lambda:int(time.time()))
        print(json.dumps(result)); return 0 if result['status']=='CURRENT' and result['reason']=='zero-conf' else 2
    except Exception as e:
        # Do not echo untrusted bytes, absolute paths or traceback in the public channel.
        reason=str(e) if type(e) is ValueError and re.fullmatch('[a-z-]{1,64}',str(e)) else 'validation-failed'
        print(json.dumps(dict(status='REFUSED',reason=reason,authorized=False))); return 2

if __name__=='__main__': sys.exit(main())
