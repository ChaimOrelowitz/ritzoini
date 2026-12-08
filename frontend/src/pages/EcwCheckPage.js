// eCW check — upload eCW encounter exports and reconcile against payments.
// The view itself lives in Payments2Page.js (it shares that file's helpers).
import { EcwCheck } from './Payments2Page';

export default function EcwCheckPage() {
  return (
    <div style={{ maxWidth: 1060 }}>
      <style>{'@media (max-width: 640px) { .p2-wide { display: none; } }'}</style>
      <div className="page-header">
        <div>
          <h2>eCW Check</h2>
          <p>Every session in eCW, whether it's locked and billed, and whether it was paid.</p>
        </div>
      </div>
      <EcwCheck />
    </div>
  );
}
