import React, { useState } from 'react';
import { reportTransfer, type ReportCategory } from '../transfer.js';

const CATEGORIES: Array<{ value: ReportCategory; label: string }> = [
  { value: 'malware', label: 'Malware or phishing' },
  { value: 'illegal', label: 'Illegal content' },
  { value: 'copyright', label: 'Copyright infringement' },
  { value: 'other', label: 'Something else' },
];

/** Collapsible "report this file" form shown to recipients. */
export function ReportForm({ secret }: { secret: string }) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<ReportCategory>('malware');
  const [details, setDetails] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');

  if (!open) {
    return (
      <button type="button" className="report-toggle" onClick={() => setOpen(true)}>
        Report this file
      </button>
    );
  }

  if (state === 'sent') {
    return <p className="report-status">Thanks. The report was sent to the operator.</p>;
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setState('sending');
    try {
      await reportTransfer(secret, category, details);
      setState('sent');
    } catch {
      setState('error');
    }
  };

  return (
    <form className="report-form" onSubmit={submit}>
      <div className="form-group">
        <label className="config-title" htmlFor="report-category">Reason</label>
        <select
          id="report-category"
          className="text-input"
          value={category}
          onChange={(event) => setCategory(event.target.value as ReportCategory)}
        >
          {CATEGORIES.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </div>
      <div className="form-group">
        <label className="config-title" htmlFor="report-details">Details (optional)</label>
        <textarea
          id="report-details"
          className="text-input"
          rows={3}
          maxLength={2000}
          value={details}
          onChange={(event) => setDetails(event.target.value)}
        />
        <span className="form-hint">
          The operator cannot open the file without its link. Only include the link if you want them to be able to.
        </span>
      </div>
      {state === 'error' && <p className="report-status">The report could not be sent. Please try again.</p>}
      <div className="wizard-actions">
        <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={state === 'sending'}>
          {state === 'sending' ? 'Sending…' : 'Send report'}
        </button>
      </div>
    </form>
  );
}
