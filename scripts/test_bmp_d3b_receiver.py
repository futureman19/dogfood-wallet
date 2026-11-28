"""Offline tests: run with pinned bmp/poc venv Python -B; no real funds or network."""
import base64
import importlib.util
import json
import os
from dataclasses import replace
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('bmp-d3b-receiver.py')
BMP = Path(os.environ.get('BMP_CHECKOUT', Path.home() / 'Desktop/bmp'))
POC = BMP / 'poc'
sys.path.insert(0, str(POC))
from agent.codec import decode, encode
from agent.vectors import KEYS
from agent_evidence.vectors import TARGET, atomic, proof, mine, digest
from agent_payment.shape import build, parse, golden_agreement


def fixture(mode='valid'):
    v = json.loads((POC / 'vectors/agent/positive.json').read_bytes()); now = v['now']
    msgs = [decode(bytes.fromhex(v['cases'][k]['envelopeHex'])) for k in ('provider-ad','request','offer','accept','ack','payment')]
    def signed(i, key):
        m = msgs[i]; return encode(m.action, m.payload, m.created, m.expires, KEYS[key])
    msgs[2].payload['body']['terms']['priceSats'] = 1000
    offer = signed(2,1); oh = decode(offer).digest
    msgs[3].payload['body']['offerHash'] = oh
    accept = signed(3,0); ah = decode(accept).digest
    msgs[4].payload['body'].update(acceptHash=ah,offerHash=oh)
    chain = [bytes.fromhex(v['cases'][k]['envelopeHex']) for k in ('provider-ad','request')] + [offer,accept,signed(4,1)]
    agreement = replace(golden_agreement(),price=1000,offer=oh,accept=ah)
    parent = bytes.fromhex(json.loads((POC/'vectors/agent_payment/positive.json').read_bytes())['cases'][0]['parents'][1]); pid = parse(parent)['txid']
    raw = build(agreement,[parent],[(pid,0)],100,1); txid = parse(raw)['txid']
    bump, root = proof(100 if mode=='height' else 101,[digest(b'fixture'),digest(parent)],{1})
    wire = atomic(raw,[] if mode=='missing' else [bump],[(parent,None if mode=='missing' else 0),(raw,None)])
    msgs[5].payload['body'].update(offerHash=oh,amountSats=1000,txid=txid,vout=0,atomicBeef=base64.b64encode(wire).decode())
    anchor = mine(bytes(32),digest(b'anchor'),now); header = mine(digest(anchor),bytes(32) if mode=='root' else root,now+1)
    request = dict(history=[dict(envelopeHex=r.hex(),receivedAt=now+i) for i,r in enumerate(chain)],rawTx=raw.hex(),envelopeHex=signed(5,0).hex(),receivedAt=now+5)
    trust = dict(observedAt=now+6,network='mainnet',paymentTxid=txid,fundingTxid=pid,fundingVout=0,conflictStatus='clear',anchorHeight=100,headers=[anchor.hex(),header.hex()],tipHash=digest(header)[::-1].hex())
    return now+6, request, trust


class Receiver(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SCRIPT.exists(), 'receiver executable missing')
        spec = importlib.util.spec_from_file_location('receiver',SCRIPT); self.m = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.m)
        self.temp = tempfile.TemporaryDirectory(dir=os.environ['TMPDIR']); self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name)/'provider.db'

    def run_stage(self,stage,req,trust,now):
        return self.m.receive(stage,self.db,req,trust,lambda:now,pow_limit=TARGET)

    def test_durable_authorization_requires_new_snapshot(self):
        n,r,t = fixture(); first=self.run_stage('qualify',r,t,n)
        self.assertEqual((first['status'],first['reason'],first['authorized']),('CURRENT','zero-conf',False))
        with self.assertRaises(ValueError): self.run_stage('authorize',r,t,n+1)
        t['observedAt']=n+1; second=self.run_stage('authorize',r,t,n+1)
        self.assertEqual((second['authorized'],second['revision'],second['parentHeight']),(True,2,101))
        t.update(observedAt=n+2,conflictStatus='conflicted'); self.assertFalse(self.run_stage('authorize',r,t,n+2)['authorized'])

    def test_full_negotiation_history_and_immutable_receipt(self):
        n,r,t=fixture(); v=json.loads((POC/'vectors/agent/positive.json').read_bytes())
        r['history'].insert(0,dict(receivedAt=v['now'],envelopeHex=v['cases']['requester-ad']['envelopeHex']))
        self.assertEqual(self.run_stage('qualify',r,t,n)['status'],'CURRENT')
        t['observedAt']=n+1; r['receivedAt']+=1
        with self.assertRaises(ValueError): self.run_stage('authorize',r,t,n+1)

    def test_proof_and_conflict_denials(self):
        for mode,conflict in [('missing','clear'),('root','clear'),('height','clear'),('valid','unavailable')]:
            with self.subTest(mode=mode, conflict=conflict):
                n,r,t=fixture(mode); t['conflictStatus']=conflict
                self.assertNotEqual(self.run_stage('qualify',r,t,n)['status'],'CURRENT')
                self.db.unlink(missing_ok=True)

    def test_bad_clock_and_wrong_trust_binding(self):
        for field,value in [('observedAt',0),('observedAt',2**32),('paymentTxid','11'*32),('tipHash','11'*32),('fundingVout',1)]:
            n,r,t=fixture(); t[field]=value
            with self.subTest(field=field),self.assertRaises(ValueError): self.run_stage('qualify',r,t,n)

    def test_context_or_raw_substitution(self):
        for mode in ('times','raw','ack'):
            n,r,t=fixture()
            if mode=='times': r['history'][1]['receivedAt']-=500
            if mode=='ack': r['history'].pop()
            if mode=='raw': r['rawTx']=r['rawTx'][:-2]+'01'
            with self.subTest(mode=mode),self.assertRaises(ValueError): self.run_stage('qualify',r,t,n)

    def test_cli_rejects_historical_snapshot(self):
        n,r,t=fixture(); path=self.db.with_suffix('.json'); path.write_text(json.dumps(t))
        p=subprocess.run([sys.executable,'-IB',str(SCRIPT),'qualify','--bmp',str(BMP),'--db',str(self.db),'--trust',str(path)],input=json.dumps(r),capture_output=True,text=True)
        self.assertNotEqual(p.returncode,0); self.assertFalse(json.loads(p.stdout)['authorized'])

if __name__=='__main__': unittest.main()
