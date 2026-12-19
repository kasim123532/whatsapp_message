import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { API_URL } from "@/lib/api";
import { Loader2, MessageCircle } from "lucide-react";

/**
 * Landing page of the reusable invite link. Opening it asks the server for a
 * brand-new profile and continues on /connect/:id (replacing this URL, so a
 * reload keeps the same profile instead of spawning another one).
 */
const JoinAccount = () => {
  const { key } = useParams<{ key: string }>();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    if (!key || startedRef.current) return;
    startedRef.current = true;
    fetch(`${API_URL}/join/${encodeURIComponent(key)}`, { method: "POST" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.id) throw new Error(data.error || "Не удалось создать подключение");
        navigate(`/connect/${data.id}`, { replace: true });
      })
      .catch((err) => setError(err.message || "Сервер недоступен"));
  }, [key, navigate]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm text-center space-y-4">
        <div className="flex items-center justify-center gap-2">
          <MessageCircle className="h-6 w-6 text-primary" />
          <h1 className="text-xl font-display font-bold">Подключение WhatsApp</h1>
        </div>
        {error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : (
          <Loader2 className="h-8 w-8 animate-spin text-primary mx-auto" />
        )}
      </div>
    </div>
  );
};

export default JoinAccount;
