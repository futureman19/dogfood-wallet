import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SendTicket, SentReceipt } from '../src/renderer/src/screens/SendTicket';

for (const method of ['move','claim'] as const) test(`${method}: pending and accepted ticket copy`, () => {
  const noop = () => {};
  const message = 'Nothing was sent. This wallet cannot tell which collection this Box belongs to, so it did not send.';
  const ticket = renderToStaticMarkup(<SendTicket method={method} boxName="Example" feeSats="3" network="BSV testnet" busy={false} error={new Error(message)} onSend={noop} onCancel={noop}/>);
  const receipt = renderToStaticMarkup(<SentReceipt method={method} onStatus={noop} onBack={noop}/>);
  expect(ticket).toContain(`role="alert">${message}</div>`);
  expect(ticket).toContain('Send now'); expect(ticket).toContain('Not yet'); expect(ticket).not.toContain('Check the chain');
  expect(ticket.includes('The key cannot sign again.')).toBe(method === 'move');
  expect(receipt.includes('The key stays marked used: do not sign again.')).toBe(method === 'move');
  expect(receipt).toContain('Sending is not confirmation.');
});
