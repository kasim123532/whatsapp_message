import { DashboardLayout } from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Loader2, Settings as SettingsIcon, Cpu } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/api";
import { toast } from "sonner";

type Engine = "wwebjs" | "baileys";

interface SettingsData {
  newSessionEngine: Engine;
  available: Record<Engine, boolean>;
  sessions: Record<Engine, number>;
  /** Sessions held in memory right now. */
  live?: Record<Engine, number>;
  memory?: { serverMb: number; browsersMb: number | null };
}

const Settings = () => {
  const queryClient = useQueryClient();

  const { data, isLoading, isError } = useQuery<SettingsData>({
    queryKey: ["settings"],
    queryFn: () => apiRequest("/settings"),
    refetchInterval: 30000 // the memory line is a live reading
  });

  const engineMutation = useMutation({
    mutationFn: (newSessionEngine: Engine) =>
      apiRequest("/settings", { method: "PUT", body: JSON.stringify({ newSessionEngine }) }),
    onSuccess: (next: SettingsData) => {
      queryClient.setQueryData(["settings"], next);
      toast.success(
        next.newSessionEngine === "baileys"
          ? "Новые сессии будут создаваться на Baileys"
          : "Новые сессии будут создаваться на whatsapp-web.js"
      );
    },
    onError: (err: any) => toast.error(err.message || "Не удалось сохранить")
  });

  const baileysAvailable = !!data?.available.baileys;
  const useBaileys = data?.newSessionEngine === "baileys" && baileysAvailable;

  return (
    <DashboardLayout>
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex items-center gap-2">
          <SettingsIcon className="h-6 w-6 text-primary" />
          <h1 className="text-2xl font-display font-bold">Настройки</h1>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg font-display flex items-center gap-2">
              <Cpu className="h-4 w-4" />
              Движок WhatsApp
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {isLoading && <Loader2 className="h-5 w-5 animate-spin text-primary" />}
            {isError && <p className="text-sm text-destructive">Не удалось загрузить настройки</p>}

            {data && (
              <>
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <label htmlFor="baileys-switch" className="text-sm font-semibold">
                      Создавать новые сессии на Baileys
                    </label>
                    <p className="text-xs text-muted-foreground">
                      Baileys работает напрямую по протоколу, без браузера: около 40–100 МБ на аккаунт
                      вместо ~600 МБ у whatsapp-web.js. Касается только новых сессий (кнопка «QR» и ссылка-приглашение).
                      Уже подключённые аккаунты не меняются.
                    </p>
                  </div>
                  <Switch
                    id="baileys-switch"
                    checked={useBaileys}
                    disabled={!baileysAvailable || engineMutation.isPending}
                    onCheckedChange={(on) => engineMutation.mutate(on ? "baileys" : "wwebjs")}
                  />
                </div>

                {!baileysAvailable && (
                  <p className="text-xs rounded-md border border-dashed p-3 text-muted-foreground">
                    Движок Baileys ещё не подключён в этой версии, поэтому переключатель заблокирован. Сейчас все
                    новые сессии создаются на whatsapp-web.js. План внедрения и миграции:{" "}
                    <code className="text-[11px]">docs/BAILEYS_PLAN.md</code>.
                  </p>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  <Badge variant="secondary">whatsapp-web.js: {data.sessions.wwebjs} сесс.</Badge>
                  <Badge variant="secondary">Baileys: {data.sessions.baileys} сесс.</Badge>
                </div>

                {data.memory && data.live && (
                  <div className="space-y-1 rounded-md border p-3 text-xs text-muted-foreground">
                    <div className="font-semibold text-foreground">Память сейчас</div>
                    <div>
                      Браузеры whatsapp-web.js:{" "}
                      {data.memory.browsersMb === null ? "нет данных" : `${data.memory.browsersMb} МБ`}, запущено
                      сессий: {data.live.wwebjs}
                      {data.live.wwebjs > 0 && data.memory.browsersMb
                        ? ` (≈${Math.round(data.memory.browsersMb / data.live.wwebjs)} МБ на сессию)`
                        : ""}
                    </div>
                    <div>
                      Сервер и все сессии Baileys: {data.memory.serverMb} МБ, запущено сессий: {data.live.baileys}
                    </div>
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
};

export default Settings;
