import { useState } from "react";
import { api, describeError } from "../../lib/api";
import { pushToast } from "../../lib/toast";

/** Account deletion: the server asks for the password again, deletes the owner's agents and progress, and signs everything out. */
export function DeleteAccountModal({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.deleteAccount(password);
      pushToast("Your account was deleted.", "success");
      onClose();
      onDeleted();
    } catch (err) {
      setBusy(false);
      setError(describeError(err).message);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <b>Delete account</b>
          <button type="button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <form onSubmit={submit} className="auth-form">
          <p>This cannot be undone. Your agents stop working for good and you are signed out everywhere.</p>
          <input
            type="password"
            placeholder="your password"
            aria-label="your password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          {error && <p className="error">{error}</p>}
          <button type="submit" disabled={busy}>
            Delete my account
          </button>
        </form>
      </div>
    </div>
  );
}
