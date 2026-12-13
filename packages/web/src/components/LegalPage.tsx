import React from 'react';

const contact = import.meta.env.VITE_CONTACT_EMAIL;

function Contact() {
  return contact ? <a href={`mailto:${contact}`}>{contact}</a> : <span>the operator of this site</span>;
}

/**
 * Plain-language Terms and Privacy pages. They describe what the code actually
 * does; the operator should review them for their jurisdiction before launch.
 */
export function LegalPage({ kind, onBack }: { kind: 'terms' | 'privacy'; onBack: () => void }) {
  return (
    <section className="wizard-container">
      <div className="wizard-card legal-page">
        {kind === 'terms' ? <Terms /> : <Privacy />}
        <div className="wizard-actions">
          <button type="button" className="btn-secondary" onClick={onBack}>Back</button>
        </div>
      </div>
    </section>
  );
}

function Terms() {
  return (
    <>
      <h2>Terms of use</h2>
      <p>VoidShare lets you send a file that is encrypted in your browser and deleted automatically.</p>
      <h3>You may not use VoidShare to share</h3>
      <ul>
        <li>malware, phishing pages or anything meant to harm the recipient's device or accounts;</li>
        <li>content that is illegal where you or the recipient are, including child sexual abuse material;</li>
        <li>material you do not have the right to distribute.</li>
      </ul>
      <h3>How it works and its limits</h3>
      <ul>
        <li>Files are deleted when they expire or reach their download limit. Deleted files cannot be recovered.</li>
        <li>The service is provided as is, free of charge, with no guarantee of availability. Keep your own copy of anything important.</li>
        <li>Uploads are limited in size and volume to keep the service free for everyone.</li>
      </ul>
      <h3>Reporting abuse</h3>
      <p>
        Anyone who has a link can report it from the download page, or contact <Contact />. Reported
        files can be removed without notice.
      </p>
    </>
  );
}

function Privacy() {
  return (
    <>
      <h2>Privacy</h2>
      <p>VoidShare is built so that the server cannot read your files.</p>
      <h3>What the server never receives</h3>
      <ul>
        <li>Your file's contents or its name, which are encrypted in your browser before upload.</li>
        <li>The decryption key. It is in the part of the link after <code>#</code>, which browsers do not send to servers.</li>
      </ul>
      <h3>What the server stores, and for how long</h3>
      <ul>
        <li>For each transfer: encrypted chunks, the encrypted file name, its size, expiry time, download limit and count.
          All of it is deleted when the transfer expires or runs out of downloads.</li>
        <li>For abuse prevention: a salted hash of your IP address with the number of bytes uploaded that day, deleted the next day.</li>
        <li>Abuse reports you submit, deleted together with the reported transfer.</li>
      </ul>
      <h3>What is not collected</h3>
      <ul>
        <li>No accounts, cookies, analytics or third-party scripts and fonts.</li>
        <li>Request logs contain no IP addresses or transfer identifiers.</li>
      </ul>
      <p>
        Encrypted chunks are kept with an object storage provider, which may keep its own access logs.
        Questions: <Contact />.
      </p>
    </>
  );
}
