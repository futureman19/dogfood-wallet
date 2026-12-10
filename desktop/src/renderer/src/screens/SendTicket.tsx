

interface TicketProps {
  boxName: string;
  feeSats: string;
  method: 'move' | 'claim';
  network: string;
  busy: boolean;
  error: unknown;
  onSend: () => void;
  onCancel: () => void;
}

export function SendTicket({ boxName, feeSats, method, network, busy, error, onSend, onCancel }: TicketProps) {
  return <section aria-labelledby="send-title">
    <p className="eyebrow">Move / 4 · Send</p><h1 id="send-title">Send this move?</h1>
    <article className="panel move-ticket">
      <p>{boxName} · The exact signed bytes are archived. One press sends them to {network}.</p>
      <p>Network fee: {feeSats} sats.</p>
      <p className="warning">Once sent, this cannot be undone.{method === 'move' && ' The key cannot sign again.'}</p>
      {error ? <div className="dangerbox" role="alert">{typeof error === 'object' && 'message' in error ? String(error.message) : String(error)}</div> : null}
      <div className="actions"><button type="button" className="primary" disabled={busy} onClick={onSend}>Send now</button><button type="button" disabled={busy} onClick={onCancel}>Not yet</button></div>
    </article>
  </section>;
}

export function SentReceipt({method, onStatus, onBack}: Pick<TicketProps, 'method'> & {onStatus: () => void; onBack: () => void}) {
  return <section aria-labelledby="sent-title">
    <p className="eyebrow">Move / 4 · Sent</p><h1 id="sent-title">Sent. Waiting for confirmation</h1>
    <article className="panel"><p>Sent to the network · Sending is not confirmation.{method === 'move' && ' The key stays marked used: do not sign again.'}</p>
      <div className="actions"><button className="primary" onClick={onStatus}>View move status</button><button onClick={onBack}>Back to BoxSV</button></div>
    </article>
  </section>;
}
