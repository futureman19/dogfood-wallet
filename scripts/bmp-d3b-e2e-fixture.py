"""Private subprocess of bmp-d3b-e2e.ts. Synthetic SPV only; never a runner adapter."""
import importlib.util
import json
import sys
from pathlib import Path

bmp, stage, db_path = sys.argv[1:]
sys.path.insert(0, str(Path(bmp) / 'poc'))
from agent.codec import decode
from agent.links import check_links
from agent_evidence.vectors import TARGET, digest, mine, proof

fixture = json.load(sys.stdin)
request = fixture['request']
if stage == 'closeout':
    messages = [decode(bytes.fromhex(row['envelopeHex']), now=row['receivedAt']) for row in request['history']]
    payment = decode(bytes.fromhex(request['envelopeHex']), expected_action='PAYMENT', now=request['receivedAt'])
    lookup = {msg.digest: msg for msg in [*messages, payment]}
    pid = payment.payload['body']['txid'] + '.0'
    for field, action in [('deliverHex', 'DELIVER'), ('receiptHex', 'RECEIPT')]:
        msg = decode(bytes.fromhex(fixture['closeout'][field]), expected_action=action, now=fixture['checkedAt'])
        check_links(msg, messages[2], lookup, now=fixture['checkedAt'])
        assert msg.payload['body']['paymentId'] == pid
        lookup[msg.digest] = msg
    assert msg.payload['body']['outcome'] == 'accepted'
    print(json.dumps({'verified': True}))
else:
    spec = importlib.util.spec_from_file_location('receiver', Path(__file__).with_name('bmp-d3b-receiver.py'))
    receiver = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(receiver)
    # Derive trusted roots from controller-created parent bytes, not PAYMENT/BEEF.
    parent = digest(bytes.fromhex(fixture['parent']))
    _, root = proof(101, [bytes.fromhex('bc' * 32), parent], {1})
    at = request['receivedAt']
    anchor = mine(bytes(32), digest(b'D3B fixture anchor'), at - 2)
    tip = mine(digest(anchor), root, at - 1)
    observed = fixture['checkedAt']
    trust = dict(network='mainnet', observedAt=observed, conflictStatus='clear',
                 paymentTxid=digest(bytes.fromhex(request['rawTx']))[::-1].hex(),
                 fundingTxid=parent[::-1].hex(), fundingVout=0, anchorHeight=100,
                 headers=[anchor.hex(), tip.hex()], tipHash=digest(tip)[::-1].hex())
    result = receiver.receive(stage, Path(db_path), request, trust, lambda: observed, pow_limit=TARGET)
    print(json.dumps(result))
