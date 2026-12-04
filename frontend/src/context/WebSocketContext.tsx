import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { WS_URL, getToken } from "@/lib/api";
import { toast } from "sonner";
import { WhatsAppProfile } from "@/types";

const WebSocketContext = createContext<WebSocket | null>(null);

export const WebSocketProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const retryCountRef = useRef(0);
  const [socket, setSocket] = useState<WebSocket | null>(null);

  useEffect(() => {
    function connect() {
      if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
        return;
      }

      console.log(`[WS] Connecting to ${WS_URL}...`);
      const ws = new WebSocket(`${WS_URL}?token=${encodeURIComponent(getToken() ?? "")}`);
      wsRef.current = ws;

      ws.onopen = () => {
        console.log("[WS] Connected to backend");
        retryCountRef.current = 0; // Reset retry count on success
        setSocket(ws);
        // Resync in case a status/qr broadcast fired while we were disconnected/reconnecting
        queryClient.invalidateQueries({ queryKey: ["accounts"] });
      };

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          
          if (payload.type === "qr") {
            queryClient.setQueryData<WhatsAppProfile[]>(["accounts"], (old) => {
              if (!old) return old;
              return old.map((acc) =>
                acc.id === payload.id
                  ? {
                      ...acc,
                      qr: payload.qr,
                      qrExpiresAt: payload.expiresAt ?? null,
                      running: true,
                      linking: false,
                      status: "CONNECTING"
                    }
                  : acc
              );
            });
          } else if (payload.type === "linking") {
            queryClient.setQueryData<WhatsAppProfile[]>(["accounts"], (old) =>
              old?.map((acc) =>
                acc.id === payload.id
                  ? { ...acc, qr: null, qrExpiresAt: null, linking: true, running: true }
                  : acc
              )
            );
          } else if (payload.type === "qr_expired") {
            queryClient.setQueryData<WhatsAppProfile[]>(["accounts"], (old) => {
              if (!old) return old;
              return old.map((acc) =>
                acc.id === payload.id
                  ? { ...acc, qr: null, qrExpiresAt: null, running: false }
                  : acc
              );
            });
          } else if (payload.type === "removed") {
            // A draft profile nobody scanned (or a duplicate number) was discarded server-side.
            if (payload.reason) toast.error(payload.reason);
            queryClient.setQueryData<WhatsAppProfile[]>(["accounts"], (old) =>
              old ? old.filter((acc) => acc.id !== payload.id) : old
            );
          } else if (payload.type === "status") {
            queryClient.setQueryData<WhatsAppProfile[]>(["accounts"], (old) => {
              if (!old) return old;

              const existingAccount = old.find((acc) => acc.id === payload.id);
              const displayPhone = payload.phone || existingAccount?.phone || payload.id;
              if (existingAccount && existingAccount.status !== payload.status) {
                if (payload.status === "CONNECTED") {
                  toast.success(`Аккаунт ${displayPhone} подключен`);
                } else if (payload.status === "DISCONNECTED") {
                  toast.info(payload.error || `Аккаунт ${displayPhone} отключен`);
                } else if (payload.status === "BANNED") {
                  toast.error(`Аккаунт ${displayPhone} заблокирован!`);
                }
              }

              // The number may have moved here from another profile.
              if (payload.status === "CONNECTED") {
                setTimeout(() => queryClient.invalidateQueries({ queryKey: ["accounts"] }), 0);
              }

              const stillRunning =
                payload.status === "CONNECTED" || payload.status === "CONNECTING";

              return old.map((acc) =>
                acc.id === payload.id
                  ? {
                      ...acc,
                      status: payload.status,
                      phone: payload.phone ?? acc.phone,
                      lastError: payload.error ?? null,
                      running: stillRunning,
                      linking: false,
                      qr: stillRunning && payload.status === "CONNECTING" ? acc.qr : null,
                      qrExpiresAt:
                        stillRunning && payload.status === "CONNECTING"
                          ? acc.qrExpiresAt
                          : null
                    }
                  : acc
              );
            });
          } else if (payload.type === "campaign") {
            // Живые обновления рассылок: сервер сам присылает событие при
            // старте/паузе/отправке/завершении, поллинг остаётся лишь страховкой.
            queryClient.invalidateQueries({ queryKey: ["campaigns"] });
            if (payload.id) {
              queryClient.invalidateQueries({ queryKey: ["campaign-recipients", payload.id] });
            }
          }
        } catch (err) {
          console.error("[WS] Message parsing error:", err);
        }
      };

      ws.onclose = () => {
        console.log("[WS] Connection closed. Retrying...");
        wsRef.current = null;
        setSocket(null);

        // Exponential backoff capped at 16s
        const backoff = Math.min(1000 * Math.pow(2, retryCountRef.current), 16000);
        retryCountRef.current += 1;
        
        reconnectTimeoutRef.current = setTimeout(() => {
          connect();
        }, backoff);
      };

      ws.onerror = (error) => {
        console.error("[WS] Socket error:", error);
      };
    }

    connect();

    return () => {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (wsRef.current) {
        wsRef.current.onclose = null; // Prevent reconnect on cleanup unmount
        wsRef.current.close();
      }
    };
  }, [queryClient]);

  return (
    <WebSocketContext.Provider value={socket}>
      {children}
    </WebSocketContext.Provider>
  );
};

export const useWebSocket = () => useContext(WebSocketContext);
