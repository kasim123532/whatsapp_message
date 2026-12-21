import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { DashboardLayout } from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  Plus, Search, Trash2, Users, Phone, FolderPlus, ChevronRight, ChevronDown,
  Import, CheckCircle2, XCircle, Loader2, FolderOpen, UserPlus,
  ChevronLeft, ArrowRightLeft, Download, X, Folder, ListTree, ArrowLeft
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest, API_URL, authHeaders } from "@/lib/api";
import { toast } from "sonner";
import { Contact, ContactGroup } from "@/types";
import { contactMatches, parseQuery, splitByTokens } from "@/lib/contactSearch";

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
/** Сколько результатов глобального поиска рисуем сразу (остальное — уточнить запрос). */
const GLOBAL_RESULTS_LIMIT = 200;

// Состояние дерева папок переживает перезагрузку страницы (браузерный localStorage).
const UI_KEY = "contacts.ui.v1";
type UiState = {
  expanded?: Record<string, boolean>;
  viewMode?: "tree" | "folders";
  folderId?: string | null;
  selected?: { groupId: string; subGroupId: string } | null;
};
const loadUi = (): UiState => {
  try {
    return JSON.parse(localStorage.getItem(UI_KEY) || "{}") || {};
  } catch {
    return {};
  }
};

const Contacts = () => {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  // "all" — искать по всем контактам, "sub" — только в открытой подгруппе.
  const [searchScope, setSearchScope] = useState<"all" | "sub">("all");
  const deferredSearch = useDeferredValue(search);
  const searchTokens = useMemo(() => parseQuery(deferredSearch), [deferredSearch]);
  const [selectedSubGroup, setSelectedSubGroup] = useState<{ groupId: string; subGroupId: string } | null>(
    () => loadUi().selected ?? null
  );
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(() => loadUi().expanded ?? {});
  // "tree" — раскрывающийся список, "folders" — как в проводнике (заходим в папку).
  const [viewMode, setViewMode] = useState<"tree" | "folders">(() => loadUi().viewMode ?? "tree");
  const [openFolderId, setOpenFolderId] = useState<string | null>(() => loadUi().folderId ?? null);

  useEffect(() => {
    try {
      localStorage.setItem(
        UI_KEY,
        JSON.stringify({
          expanded: expandedGroups,
          viewMode,
          folderId: openFolderId,
          selected: selectedSubGroup
        } satisfies UiState)
      );
    } catch {
      /* localStorage недоступен — просто не запоминаем */
    }
  }, [expandedGroups, viewMode, openFolderId, selectedSubGroup]);

  // Dialog states
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  const [subGroupDialogOpen, setSubGroupDialogOpen] = useState(false);
  const [contactDialogOpen, setContactDialogOpen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [moveDialogOpen, setMoveDialogOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

  const [newGroupName, setNewGroupName] = useState("");
  const [newSubGroupName, setNewSubGroupName] = useState("");
  const [targetGroupId, setTargetGroupId] = useState("");
  const [newContact, setNewContact] = useState({ name: "", phone: "", variables: "" });
  const [importText, setImportText] = useState("");

  // Selection + pagination
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [moveTargetGroupId, setMoveTargetGroupId] = useState("");
  const [moveTargetSubGroupId, setMoveTargetSubGroupId] = useState("");

  // WhatsApp verification runs sequentially with a cancellable loop so the
  // UI can show progress and the user can stop a 500-contact run.
  const [checkingIds, setCheckingIds] = useState<Set<string>>(new Set());
  const [checkProgress, setCheckProgress] = useState<{ done: number; total: number } | null>(null);
  const checkCancelRef = useRef(false);
  const isChecking = checkProgress !== null;

  // Queries
  const { data: groups = [], isLoading } = useQuery<ContactGroup[]>({
    queryKey: ["contactGroups"],
    queryFn: () => apiRequest("/contacts/groups")
  });

  // Mutations
  const createGroupMutation = useMutation({
    mutationFn: (name: string) => apiRequest("/contacts/groups", { method: "POST", body: JSON.stringify({ name }) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      setGroupDialogOpen(false);
      setNewGroupName("");
      toast.success("Группа создана");
    },
    onError: (err: any) => toast.error(err.message)
  });

  const deleteGroupMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/contacts/groups/${id}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      if (selectedSubGroup?.groupId === id) setSelectedSubGroup(null);
      toast.success("Группа удалена");
    },
    onError: (err: any) => toast.error(err.message)
  });

  const createSubGroupMutation = useMutation({
    mutationFn: (data: { groupId: string; name: string }) =>
      apiRequest("/contacts/subgroups", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      setSubGroupDialogOpen(false);
      setNewSubGroupName("");
      toast.success("Подгруппа создана");
    },
    onError: (err: any) => toast.error(err.message)
  });

  const deleteSubGroupMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/contacts/subgroups/${id}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      if (selectedSubGroup?.subGroupId === id) setSelectedSubGroup(null);
      toast.success("Подгруппа удалена");
    },
    onError: (err: any) => toast.error(err.message)
  });

  const createContactsMutation = useMutation({
    mutationFn: (data: { subGroupId: string; name?: string; phone?: string; variables?: Record<string, string>; contacts?: any[] }) =>
      apiRequest("/contacts/contacts", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      setContactDialogOpen(false);
      setImportDialogOpen(false);
      setNewContact({ name: "", phone: "", variables: "" });
      setImportText("");
      toast.success("Контакты добавлены");
    },
    onError: (err: any) => toast.error(err.message)
  });

  const deleteContactMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/contacts/contacts/${id}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      setSelectedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      toast.success("Контакт удален");
    },
    onError: (err: any) => toast.error(err.message)
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: (ids: string[]) =>
      apiRequest("/contacts/contacts/bulk-delete", { method: "POST", body: JSON.stringify({ ids }) }),
    onSuccess: (data: { count: number }) => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      setSelectedIds(new Set());
      setBulkDeleteOpen(false);
      toast.success(data.count === 1 ? "Контакт удален" : `Удалено контактов: ${data.count}`);
    },
    onError: (err: any) => toast.error(err.message)
  });

  const bulkMoveMutation = useMutation({
    mutationFn: (data: { ids: string[]; targetSubGroupId: string }) =>
      apiRequest("/contacts/contacts/bulk-move", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: (data: { count: number }, variables) => {
      queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      setSelectedIds(new Set());
      setMoveDialogOpen(false);
      // If contacts were moved out of the current view, keep the user on a valid page
      setPage(1);
      if (variables.targetSubGroupId !== selectedSubGroup?.subGroupId) {
        const targetGroup = groups.find((g) => g.subGroups.some((sg) => sg.id === variables.targetSubGroupId));
        if (targetGroup) {
          setSelectedSubGroup({ groupId: targetGroup.id, subGroupId: variables.targetSubGroupId });
        }
      }
      toast.success(`Перемещено контактов: ${data.count}`);
    },
    onError: (err: any) => toast.error(err.message)
  });

  const checkWhatsAppMutation = useMutation({
    mutationFn: (contactId: string) =>
      apiRequest(`/contacts/contacts/${contactId}/check-whatsapp`, { method: "POST" }),
    onMutate: (contactId) => {
      setCheckingIds((prev) => new Set(prev).add(contactId));
      // Snapshot the previous status so a transient failure restores it
      // instead of wiping a known exists/not_found back to unknown.
      let prevStatus: Contact["whatsappStatus"] = "unknown";
      // Set status to checking instantly in client-side state cache
      queryClient.setQueryData<ContactGroup[]>(["contactGroups"], (old) => {
        if (!old) return old;
        return old.map((g) => ({
          ...g,
          subGroups: g.subGroups.map((sg) => ({
            ...sg,
            contacts: sg.contacts.map((c) => {
              if (c.id === contactId) {
                prevStatus = c.whatsappStatus ?? "unknown";
                return { ...c, whatsappStatus: "checking" as const };
              }
              return c;
            })
          }))
        }));
      });
      return { prevStatus };
    },
    onSuccess: (data, contactId) => {
      queryClient.setQueryData<ContactGroup[]>(["contactGroups"], (old) => {
        if (!old) return old;
        return old.map((g) => ({
          ...g,
          subGroups: g.subGroups.map((sg) => ({
            ...sg,
            contacts: sg.contacts.map((c) =>
              c.id === contactId ? { ...c, whatsappStatus: data.whatsappStatus } : c
            )
          }))
        }));
      });
      // No toast here: bulk runs report one summary, single checks toast
      // via the per-call onSuccess option in handleCheckSingle.
    },
    onError: (err: any, contactId, context: any) => {
      // Restore the previous known status instead of dropping to unknown
      const prevStatus = context?.prevStatus ?? "unknown";
      queryClient.setQueryData<ContactGroup[]>(["contactGroups"], (old) => {
        if (!old) return old;
        return old.map((g) => ({
          ...g,
          subGroups: g.subGroups.map((sg) => ({
            ...sg,
            contacts: sg.contacts.map((c) =>
              c.id === contactId ? { ...c, whatsappStatus: prevStatus } : c
            )
          }))
        }));
      });
    },
    onSettled: (_data, _err, contactId) => {
      setCheckingIds((prev) => {
        if (!prev.has(contactId)) return prev;
        const next = new Set(prev);
        next.delete(contactId);
        return next;
      });
    }
  });

  const toggleGroup = (groupId: string) => {
    // По умолчанию папка раскрыта (undefined), поэтому «текущее» значение — !== false.
    setExpandedGroups((prev) => ({
      ...prev,
      [groupId]: prev[groupId] === false
    }));
  };

  const handleAddGroup = () => {
    if (!newGroupName.trim()) {
      toast.error("Введите название группы");
      return;
    }
    createGroupMutation.mutate(newGroupName.trim());
  };

  const handleAddSubGroup = () => {
    if (!newSubGroupName.trim() || !targetGroupId) {
      toast.error("Заполните все поля");
      return;
    }
    createSubGroupMutation.mutate({ groupId: targetGroupId, name: newSubGroupName.trim() });
  };

  const handleAddContact = () => {
    if (!selectedSubGroup || !newContact.phone.trim()) {
      toast.error("Заполните номер телефона");
      return;
    }
    const vars: Record<string, string> = {};
    if (newContact.variables.trim()) {
      newContact.variables.split(";").forEach((v, i) => {
        vars[`field_${i + 1}`] = v.trim();
      });
    }
    createContactsMutation.mutate({
      subGroupId: selectedSubGroup.subGroupId,
      name: newContact.name.trim() || newContact.phone.trim(),
      phone: newContact.phone.trim(),
      variables: vars
    });
  };

  const handleImport = () => {
    if (!selectedSubGroup || !importText.trim()) {
      toast.error("Вставьте данные для импорта");
      return;
    }
    const lines = importText.trim().split("\n").filter((l) => l.trim());
    const parsedContacts = lines.map((line) => {
      const parts = line.split(";").map((p) => p.trim());
      const phone = parts[0] || "";
      const vars: Record<string, string> = {};
      parts.slice(1).forEach((v, i) => {
        vars[`field_${i + 1}`] = v;
      });
      return {
        name: phone,
        phone,
        variables: vars
      };
    });

    createContactsMutation.mutate({
      subGroupId: selectedSubGroup.subGroupId,
      contacts: parsedContacts
    });
  };

  // Single per-row check with its own toast; guarded against double-run.
  const handleCheckSingle = (contactId: string) => {
    if (checkingIds.has(contactId)) return;
    checkWhatsAppMutation.mutate(contactId, {
      onSuccess: (data: { whatsappStatus: string }) => {
        toast(data.whatsappStatus === "exists" ? "WhatsApp аккаунт найден" : "WhatsApp аккаунт не найден", {
          icon: data.whatsappStatus === "exists" ? "✅" : "❌"
        });
      },
      onError: (err: any) => {
        toast.error(err.message || "Ошибка верификации");
      }
    });
  };

  // Contacts per batch request (backend checks them in parallel across all
  // connected accounts) and a short pause between batches.
  const CHECK_BATCH_SIZE = 40;
  const CHECK_BATCH_PAUSE_MS = 500;

  // Apply many statuses to the cached groups in one pass.
  const applyStatuses = (statuses: Map<string, Contact["whatsappStatus"]>) => {
    if (statuses.size === 0) return;
    queryClient.setQueryData<ContactGroup[]>(["contactGroups"], (old) => {
      if (!old) return old;
      return old.map((g) => ({
        ...g,
        subGroups: g.subGroups.map((sg) =>
          sg.contacts.some((c) => statuses.has(c.id))
            ? {
                ...sg,
                contacts: sg.contacts.map((c) =>
                  statuses.has(c.id) ? { ...c, whatsappStatus: statuses.get(c.id)! } : c
                )
              }
            : sg
        )
      }));
    });
  };

  // Cancellable batched loop shared by "check selected" and "check all".
  // Returns per-run tallies; callers decide whether to split/move afterwards.
  const runSequentialCheck = async (ids: string[]) => {
    let found = 0;
    let notFound = 0;
    let failed = 0;
    let abortedNoAccount = false;
    let done = 0;
    for (let start = 0; start < ids.length; start += CHECK_BATCH_SIZE) {
      if (checkCancelRef.current) break;
      const batch = ids.slice(start, start + CHECK_BATCH_SIZE);
      setCheckingIds((prev) => {
        const next = new Set(prev);
        batch.forEach((id) => next.add(id));
        return next;
      });
      try {
        const data: { results: { id: string; whatsappStatus?: Contact["whatsappStatus"]; error?: string }[] } =
          await apiRequest(`/contacts/contacts/check-whatsapp-batch`, {
            method: "POST",
            body: JSON.stringify({ ids: batch })
          });
        const statuses = new Map<string, Contact["whatsappStatus"]>();
        for (const r of data.results ?? []) {
          if (r.whatsappStatus === "exists") found++;
          else if (r.whatsappStatus === "not_found") notFound++;
          else failed++;
          if (r.whatsappStatus) statuses.set(r.id, r.whatsappStatus);
        }
        applyStatuses(statuses);
      } catch (err: any) {
        failed += batch.length;
        // No point hammering the rest when there is nothing to check with
        if (String(err?.message ?? "").includes("No connected")) {
          abortedNoAccount = true;
          toast.error(err.message || "Нет подключенных WhatsApp аккаунтов");
        }
      } finally {
        setCheckingIds((prev) => {
          const next = new Set(prev);
          batch.forEach((id) => next.delete(id));
          return next;
        });
      }
      if (abortedNoAccount) break;
      done += batch.length;
      setCheckProgress({ done, total: ids.length });
      if (done < ids.length && !checkCancelRef.current) {
        await new Promise((r) => setTimeout(r, CHECK_BATCH_PAUSE_MS));
      }
    }
    return { found, notFound, failed, abortedNoAccount, cancelled: checkCancelRef.current };
  };

  // Bulk toolbar: verify only the selected contacts, no regrouping.
  const handleCheckSelected = async () => {
    if (!selectedSubGroup || selectedIdList.length === 0 || isChecking) return;
    checkCancelRef.current = false;
    setCheckProgress({ done: 0, total: selectedIdList.length });
    const { found, notFound, failed, cancelled } = await runSequentialCheck(selectedIdList);
    setCheckProgress(null);
    await queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
    if (cancelled) {
      toast.info("Проверка отменена");
      return;
    }
    toast.success(`Проверено: ${found + notFound + failed} (WA: ${found}, без WA: ${notFound}${failed > 0 ? `, ошибок: ${failed}` : ""})`);
  };

  // Header "Проверить WA": verify the whole subgroup, then split it —
  // contacts without WA move to a sibling "<name> — без WA" subgroup
  // (created on first use), the original keeps only WA contacts.
  // Checking a "— без WA" subgroup moves found ones back to the base.
  const handleCheckAndSplit = async () => {
    if (!selectedSubGroup || !activeSubGroup || isChecking) return;
    const targets = activeSubGroup.contacts.map((c) => c.id);
    if (targets.length === 0) {
      toast.error("Нет контактов для проверки");
      return;
    }
    checkCancelRef.current = false;
    setCheckProgress({ done: 0, total: targets.length });
    const { found, notFound, failed, abortedNoAccount, cancelled } =
      await runSequentialCheck(targets);
    if (cancelled || abortedNoAccount) {
      setCheckProgress(null);
      await queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      if (cancelled && !abortedNoAccount) toast.info("Проверка отменена");
      return;
    }
    try {
      const split = await apiRequest(
        `/contacts/subgroups/${selectedSubGroup.subGroupId}/split-non-whatsapp`,
        { method: "POST", body: JSON.stringify({ ids: targets }) }
      );
      clearSelection();
      setPage(1);
      await queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      setCheckProgress(null);
      const checked = found + notFound + failed;
      if (split.moved > 0) {
        toast.success(
          `Проверено: ${checked} (WA: ${found}, без WA: ${notFound}) → ${split.moved} перемещено в «${split.targetSubGroupName}»`
        );
      } else {
        toast.success(
          `Проверено: ${checked} (WA: ${found}, без WA: ${notFound}${failed > 0 ? `, ошибок: ${failed}` : ""})`
        );
      }
    } catch (err: any) {
      setCheckProgress(null);
      await queryClient.invalidateQueries({ queryKey: ["contactGroups"] });
      toast.error(err.message || "Ошибка разделения подгруппы");
    }
  };

  const handleCancelCheck = () => {
    checkCancelRef.current = true;
  };

  const handleDeleteContact = (contactId: string) => {
    deleteContactMutation.mutate(contactId);
  };

  const handleDeleteSubGroup = (subGroupId: string) => {
    deleteSubGroupMutation.mutate(subGroupId);
  };

  const handleDeleteGroup = (groupId: string) => {
    deleteGroupMutation.mutate(groupId);
  };

  const totalContacts = groups.reduce(
    (acc, g) => acc + g.subGroups.reduce((a, sg) => a + sg.contacts.length, 0),
    0
  );

  const activeSubGroup = selectedSubGroup
    ? groups
        .find((g) => g.id === selectedSubGroup.groupId)
        ?.subGroups.find((sg) => sg.id === selectedSubGroup.subGroupId)
    : null;

  const filteredContacts = useMemo(() => {
    if (!activeSubGroup) return [];
    if (searchTokens.length === 0) return activeSubGroup.contacts;
    const group = groups.find((g) => g.id === selectedSubGroup?.groupId);
    return activeSubGroup.contacts.filter((c) =>
      contactMatches(c, searchTokens, { groupName: group?.name, subGroupName: activeSubGroup.name })
    );
  }, [activeSubGroup, groups, selectedSubGroup?.groupId, searchTokens]);

  // Глобальный поиск: все контакты всех групп, по всем данным.
  const globalMode = searchTokens.length > 0 && (searchScope === "all" || !activeSubGroup);
  const globalResults = useMemo(() => {
    if (!globalMode) return [];
    const out: { contact: Contact; groupId: string; groupName: string; subGroupId: string; subGroupName: string }[] = [];
    for (const g of groups) {
      for (const sg of g.subGroups) {
        for (const c of sg.contacts) {
          if (contactMatches(c, searchTokens, { groupName: g.name, subGroupName: sg.name })) {
            out.push({ contact: c, groupId: g.id, groupName: g.name, subGroupId: sg.id, subGroupName: sg.name });
          }
        }
      }
    }
    return out;
  }, [globalMode, groups, searchTokens]);

  const openSearchResult = (groupId: string, subGroupId: string) => {
    setSelectedSubGroup({ groupId, subGroupId });
    setExpandedGroups((prev) => ({ ...prev, [groupId]: true }));
    setOpenFolderId(groupId);
    // Остаёмся с тем же запросом, но уже внутри подгруппы — контакт виден в контексте.
    setSearchScope("sub");
  };

  const renderHighlighted = (text: string) =>
    splitByTokens(text, searchTokens).map((part, i) =>
      part.match ? (
        <mark key={i} className="rounded-sm bg-primary/20 text-foreground px-0.5">{part.text}</mark>
      ) : (
        <Fragment key={i}>{part.text}</Fragment>
      )
    );

  // Reset selection + page when switching subgroups; reset page on search
  useEffect(() => {
    setSelectedIds(new Set());
    setPage(1);
  }, [selectedSubGroup?.subGroupId]);

  useEffect(() => {
    setPage(1);
  }, [search]);

  const totalPages = Math.max(1, Math.ceil(filteredContacts.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginatedContacts = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredContacts.slice(start, start + pageSize);
  }, [filteredContacts, safePage, pageSize]);

  const from = filteredContacts.length === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const to = Math.min(safePage * pageSize, filteredContacts.length);

  const selectedCount = useMemo(
    () => filteredContacts.filter((c) => selectedIds.has(c.id)).length,
    [filteredContacts, selectedIds]
  );
  const selectedIdList = useMemo(
    () => filteredContacts.filter((c) => selectedIds.has(c.id)).map((c) => c.id),
    [filteredContacts, selectedIds]
  );
  const allFilteredSelected = filteredContacts.length > 0 && selectedCount === filteredContacts.length;

  const pageNumbers = useMemo(() => {
    if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
    const pages = new Set([1, 2, safePage - 1, safePage, safePage + 1, totalPages - 1, totalPages]);
    return [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  }, [totalPages, safePage]);

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllFiltered = () => {
    if (allFilteredSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredContacts.forEach((c) => next.delete(c.id));
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredContacts.forEach((c) => next.add(c.id));
        return next;
      });
    }
  };

  const clearSelection = () => setSelectedIds(new Set());

  const openMoveDialog = () => {
    if (selectedIdList.length === 0) {
      toast.error("Выберите контакты");
      return;
    }
    // Default the move target to the current group so the user only picks a subgroup
    setMoveTargetGroupId(selectedSubGroup?.groupId ?? groups[0]?.id ?? "");
    setMoveTargetSubGroupId("");
    setMoveDialogOpen(true);
  };

  const handleBulkMove = () => {
    if (!moveTargetSubGroupId) {
      toast.error("Выберите целевую подгруппу");
      return;
    }
    if (moveTargetSubGroupId === selectedSubGroup?.subGroupId) {
      toast.error("Контакты уже находятся в этой подгруппе");
      return;
    }
    bulkMoveMutation.mutate({ ids: selectedIdList, targetSubGroupId: moveTargetSubGroupId });
  };

  const escapeCsvValue = (v: string) => {
    if (/[;"\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
    return v;
  };

  const handleExport = () => {
    const source = selectedIdList.length > 0
      ? filteredContacts.filter((c) => selectedIds.has(c.id))
      : filteredContacts;
    if (source.length === 0) {
      toast.error("Нет контактов для экспорта");
      return;
    }
    const lines = source.map((c) => {
      const varKeys = Object.keys(c.variables).sort((a, b) => {
        const na = parseInt(a.replace("field_", ""), 10) || 0;
        const nb = parseInt(b.replace("field_", ""), 10) || 0;
        return na - nb;
      });
      const cells = [c.phone, ...varKeys.map((k) => c.variables[k] ?? "")];
      return cells.map(escapeCsvValue).join(";");
    });
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `contacts-${activeSubGroup?.name ?? "export"}-${source.length}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast.success(`Экспортировано: ${source.length}`);
  };

  const handleExportXlsx = async () => {
    const source = selectedIdList.length > 0
      ? filteredContacts.filter((c) => selectedIds.has(c.id))
      : filteredContacts;
    if (!selectedSubGroup || source.length === 0) {
      toast.error("Нет контактов для экспорта");
      return;
    }
    try {
      const resp = await fetch(`${API_URL}/contacts/subgroups/${selectedSubGroup.subGroupId}/export.xlsx`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ ids: source.map((c) => c.id) })
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `contacts-${activeSubGroup?.name ?? "export"}-${source.length}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      toast.success(`Экспортировано: ${source.length}`);
    } catch (e: any) {
      toast.error(e.message || "Ошибка выгрузки XLSX");
    }
  };

  const moveTargetSubGroups = useMemo(() => {
    const g = groups.find((gr) => gr.id === moveTargetGroupId);
    return g?.subGroups ?? [];
  }, [groups, moveTargetGroupId]);

  const whatsappIcon = (status: Contact["whatsappStatus"]) => {
    switch (status) {
      case "checking":
        return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />;
      case "exists":
        return (
          <span title="WhatsApp найден" className="inline-flex">
            <CheckCircle2 className="h-4 w-4 text-primary" />
          </span>
        );
      case "not_found":
        return (
          <span title="WhatsApp не найден" className="inline-flex">
            <XCircle className="h-4 w-4 text-destructive" />
          </span>
        );
      default:
        return (
          <span title="Не проверен" className="inline-flex">
            <span className="h-4 w-4 rounded-full border border-dashed border-muted-foreground/50" />
          </span>
        );
    }
  };

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div>
            <h1 className="text-3xl font-display font-bold">Контакты</h1>
            <p className="text-muted-foreground mt-1">
              {groups.length} групп · {totalContacts} контактов
            </p>
          </div>
          <div className="flex gap-2 flex-wrap">
            <Dialog open={groupDialogOpen} onOpenChange={setGroupDialogOpen}>
              <DialogTrigger asChild>
                <Button variant="outline" className="gap-2">
                  <FolderPlus className="h-4 w-4" /> Новая группа
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle className="font-display">Создать группу</DialogTitle>
                </DialogHeader>
                <div className="space-y-4 mt-2">
                  <div>
                    <Label>Название группы</Label>
                    <Input
                      placeholder="Например: Клиенты"
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && handleAddGroup()}
                    />
                  </div>
                  <Button
                    onClick={handleAddGroup}
                    disabled={createGroupMutation.isPending}
                    className="w-full gradient-primary text-primary-foreground"
                  >
                    Создать
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        </motion.div>

        {/* Search across every contact and all of its data */}
        {!isLoading && totalContacts > 0 && (
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                className="pl-9 pr-9"
                placeholder="Поиск по всем контактам: имя, номер, поля, группа…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setSearch("")}
              />
              {search && (
                <button
                  type="button"
                  title="Очистить поиск"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded hover:bg-muted"
                >
                  <X className="h-4 w-4 text-muted-foreground" />
                </button>
              )}
            </div>
            {activeSubGroup && (
              <div className="flex rounded-md border border-border overflow-hidden shrink-0 text-sm">
                <button
                  type="button"
                  onClick={() => setSearchScope("all")}
                  className={`px-3 py-2 transition-colors ${searchScope === "all" ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}
                >
                  Везде
                </button>
                <button
                  type="button"
                  onClick={() => setSearchScope("sub")}
                  title={`Только в «${activeSubGroup.name}»`}
                  className={`px-3 py-2 border-l border-border transition-colors max-w-[200px] truncate ${searchScope === "sub" ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}
                >
                  В «{activeSubGroup.name}»
                </button>
              </div>
            )}
          </div>
        )}

        {isLoading ? (
          <div className="flex justify-center items-center py-20">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left panel - Groups tree */}
            <motion.div
              initial={{ opacity: 0, x: -12 }}
              animate={{ opacity: 1, x: 0 }}
              className="lg:col-span-1"
            >
              <Card className="h-fit">
                <CardHeader className="pb-3">
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="text-base font-display flex items-center gap-2">
                      <Users className="h-4 w-4 text-primary" /> Группы и подгруппы
                    </CardTitle>
                    <div className="flex rounded-md border border-border overflow-hidden">
                      <button
                        type="button"
                        title="Списком (раскрывающиеся папки)"
                        onClick={() => setViewMode("tree")}
                        className={`p-1.5 transition-colors ${viewMode === "tree" ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}
                      >
                        <ListTree className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        title="Папками, как в проводнике"
                        onClick={() => setViewMode("folders")}
                        className={`p-1.5 transition-colors ${viewMode === "folders" ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}
                      >
                        <Folder className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-1">
                  {groups.length === 0 && (
                    <p className="text-sm text-muted-foreground text-center py-6">
                      Нет групп. Создайте первую!
                    </p>
                  )}
                  {viewMode === "folders" &&
                    (() => {
                      const folder = openFolderId ? groups.find((g) => g.id === openFolderId) : null;
                      if (!folder) {
                        // Корень: все папки (группы)
                        return (
                          <div className="space-y-0.5">
                            {groups.map((group) => (
                              <div
                                key={group.id}
                                className="flex items-center gap-2 py-2 px-2 rounded-md cursor-pointer hover:bg-muted/50 transition-colors group/item"
                                onDoubleClick={() => setOpenFolderId(group.id)}
                                onClick={() => setOpenFolderId(group.id)}
                              >
                                <Folder className="h-5 w-5 text-primary fill-primary/20" />
                                <span className="text-sm font-medium flex-1">{group.name}</span>
                                <Badge variant="secondary" className="text-xs">
                                  {group.subGroups.reduce((a, sg) => a + sg.contacts.length, 0)}
                                </Badge>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteGroup(group.id);
                                  }}
                                  className="p-1 rounded hover:bg-destructive/10 opacity-0 group-hover/item:opacity-100 transition-all"
                                  title="Удалить группу"
                                >
                                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                                </button>
                              </div>
                            ))}
                          </div>
                        );
                      }
                      // Внутри папки: кнопка «назад», хлебные крошки и подгруппы
                      return (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1 pb-2 border-b border-border">
                            <button
                              onClick={() => setOpenFolderId(null)}
                              className="p-1 rounded hover:bg-muted transition-colors"
                              title="Назад ко всем папкам"
                            >
                              <ArrowLeft className="h-4 w-4" />
                            </button>
                            <button
                              onClick={() => setOpenFolderId(null)}
                              className="text-xs text-muted-foreground hover:text-foreground"
                            >
                              Все папки
                            </button>
                            <ChevronRight className="h-3 w-3 text-muted-foreground" />
                            <span className="text-sm font-medium truncate flex-1">{folder.name}</span>
                            <button
                              onClick={() => {
                                setTargetGroupId(folder.id);
                                setSubGroupDialogOpen(true);
                              }}
                              className="p-1 rounded hover:bg-muted transition-colors"
                              title="Добавить подгруппу"
                            >
                              <Plus className="h-3.5 w-3.5 text-muted-foreground" />
                            </button>
                          </div>
                          {folder.subGroups.map((sg) => {
                            const isActive = selectedSubGroup?.subGroupId === sg.id;
                            return (
                              <div
                                key={sg.id}
                                className={`flex items-center gap-2 py-1.5 px-2 rounded-md cursor-pointer transition-colors group/sub
                                ${isActive ? "bg-accent text-accent-foreground" : "hover:bg-muted/50"}`}
                                onClick={() => setSelectedSubGroup({ groupId: folder.id, subGroupId: sg.id })}
                              >
                                <Users className="h-3.5 w-3.5 text-muted-foreground" />
                                <span className="text-sm flex-1">{sg.name}</span>
                                <Badge variant="secondary" className="text-xs">
                                  {sg.contacts.length}
                                </Badge>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteSubGroup(sg.id);
                                  }}
                                  className="p-0.5 rounded hover:bg-destructive/10 opacity-0 group-hover/sub:opacity-100 transition-all"
                                >
                                  <Trash2 className="h-3 w-3 text-destructive" />
                                </button>
                              </div>
                            );
                          })}
                          {folder.subGroups.length === 0 && (
                            <p className="text-xs text-muted-foreground py-2 pl-2">Папка пуста</p>
                          )}
                        </div>
                      );
                    })()}
                  {viewMode === "tree" && groups.map((group) => {
                    const isExpanded = expandedGroups[group.id] !== false; // expanded by default
                    return (
                      <div key={group.id}>
                        <div className="flex items-center gap-1 group/item">
                          <button
                            onClick={() => toggleGroup(group.id)}
                            className="p-1 rounded hover:bg-muted transition-colors"
                          >
                            {isExpanded ? (
                              <ChevronDown className="h-4 w-4 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="h-4 w-4 text-muted-foreground" />
                            )}
                          </button>
                          <div className="flex items-center gap-2 flex-1 py-1.5 px-2 rounded-md hover:bg-muted/50 transition-colors cursor-default">
                            <FolderOpen className="h-4 w-4 text-primary" />
                            <span className="text-sm font-medium flex-1">{group.name}</span>
                            <Badge variant="secondary" className="text-xs">
                              {group.subGroups.reduce((a, sg) => a + sg.contacts.length, 0)}
                            </Badge>
                          </div>
                          <button
                            onClick={() => {
                              setTargetGroupId(group.id);
                              setSubGroupDialogOpen(true);
                            }}
                            className="p-1 rounded hover:bg-muted opacity-0 group-hover/item:opacity-100 transition-all"
                            title="Добавить подгруппу"
                          >
                            <Plus className="h-3.5 w-3.5 text-muted-foreground" />
                          </button>
                          <button
                            onClick={() => handleDeleteGroup(group.id)}
                            className="p-1 rounded hover:bg-destructive/10 opacity-0 group-hover/item:opacity-100 transition-all"
                            title="Удалить группу"
                          >
                            <Trash2 className="h-3.5 w-3.5 text-destructive" />
                          </button>
                        </div>
                        <AnimatePresence>
                          {isExpanded && (
                            <motion.div
                              initial={{ height: 0, opacity: 0 }}
                              animate={{ height: "auto", opacity: 1 }}
                              exit={{ height: 0, opacity: 0 }}
                              className="overflow-hidden ml-6 space-y-0.5"
                            >
                              {group.subGroups.map((sg) => {
                                const isActive = selectedSubGroup?.subGroupId === sg.id;
                                return (
                                  <div
                                    key={sg.id}
                                    className={`flex items-center gap-2 py-1.5 px-2 rounded-md cursor-pointer transition-colors group/sub
                                    ${isActive ? "bg-accent text-accent-foreground" : "hover:bg-muted/50"}`}
                                    onClick={() =>
                                      setSelectedSubGroup({
                                        groupId: group.id,
                                        subGroupId: sg.id
                                      })
                                    }
                                  >
                                    <Users className="h-3.5 w-3.5 text-muted-foreground" />
                                    <span className="text-sm flex-1">{sg.name}</span>
                                    <Badge variant="secondary" className="text-xs">
                                      {sg.contacts.length}
                                    </Badge>
                                    <button
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleDeleteSubGroup(sg.id);
                                      }}
                                      className="p-0.5 rounded hover:bg-destructive/10 opacity-0 group-hover/sub:opacity-100 transition-all"
                                    >
                                      <Trash2 className="h-3 w-3 text-destructive" />
                                    </button>
                                  </div>
                                );
                              })}
                              {group.subGroups.length === 0 && (
                                <p className="text-xs text-muted-foreground py-2 pl-2">
                                  Нет подгрупп
                                </p>
                              )}
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    );
                  })}
                </CardContent>
              </Card>
            </motion.div>

            {/* Right panel - Contacts */}
            <motion.div
              initial={{ opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              className="lg:col-span-2"
            >
              {globalMode && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-lg font-display flex items-center gap-2">
                      <Search className="h-4 w-4 text-primary" /> Результаты поиска
                      <Badge variant="secondary">{globalResults.length}</Badge>
                    </CardTitle>
                    <p className="text-xs text-muted-foreground">
                      Ищем «{search.trim()}» во всех группах · все слова должны совпасть
                    </p>
                  </CardHeader>
                  <CardContent>
                    {globalResults.length === 0 && (
                      <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                        <Search className="h-10 w-10 mb-3 opacity-40" />
                        <p className="text-sm">Ничего не найдено</p>
                      </div>
                    )}
                    <div className="space-y-1.5">
                      {globalResults.slice(0, GLOBAL_RESULTS_LIMIT).map(({ contact: c, groupId, groupName, subGroupId, subGroupName }) => (
                        <div
                          key={c.id}
                          role="button"
                          tabIndex={0}
                          onClick={() => openSearchResult(groupId, subGroupId)}
                          onKeyDown={(e) => e.key === "Enter" && openSearchResult(groupId, subGroupId)}
                          title="Открыть подгруппу"
                          className="flex items-center justify-between gap-3 p-3 rounded-lg hover:bg-muted/50 transition-colors cursor-pointer"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="h-9 w-9 rounded-full gradient-primary flex items-center justify-center text-primary-foreground font-semibold text-xs shrink-0">
                              {c.name ? c.name.slice(0, 2).toUpperCase() : "CO"}
                            </div>
                            <div className="min-w-0">
                              <p className="font-medium text-sm truncate">
                                {c.name ? renderHighlighted(c.name) : <>+{renderHighlighted(c.phone)}</>}
                              </p>
                              <p className="text-xs text-muted-foreground flex items-center gap-1">
                                <Phone className="h-3 w-3 shrink-0" />
                                <span>+{renderHighlighted(c.phone)}</span>
                              </p>
                              {Object.keys(c.variables).length > 0 && (
                                <p className="text-xs text-primary/70 break-words">
                                  {Object.entries(c.variables).map(([k, v], i) => (
                                    <Fragment key={k}>
                                      {i > 0 && ", "}
                                      {k}={renderHighlighted(String(v ?? ""))}
                                    </Fragment>
                                  ))}
                                </p>
                              )}
                              <p className="text-xs text-muted-foreground flex items-center gap-1 mt-0.5">
                                <FolderOpen className="h-3 w-3 shrink-0" />
                                <span className="truncate">
                                  {renderHighlighted(groupName)} <ChevronRight className="inline h-3 w-3" /> {renderHighlighted(subGroupName)}
                                </span>
                              </p>
                            </div>
                          </div>
                          <div className="shrink-0">{whatsappIcon(c.whatsappStatus)}</div>
                        </div>
                      ))}
                    </div>
                    {globalResults.length > GLOBAL_RESULTS_LIMIT && (
                      <p className="text-xs text-muted-foreground text-center mt-4 pt-4 border-t">
                        Показаны первые {GLOBAL_RESULTS_LIMIT} из {globalResults.length} — уточните запрос
                      </p>
                    )}
                  </CardContent>
                </Card>
              )}
              <Card className={globalMode ? "hidden" : undefined}>
                <CardHeader>
                  {activeSubGroup ? (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <CardTitle className="text-lg font-display">{activeSubGroup.name}</CardTitle>
                      <div className="flex gap-2 flex-wrap">
                        <Button
                          size="sm"
                          variant="outline"
                          className="gap-1.5"
                          onClick={() => setContactDialogOpen(true)}
                        >
                          <UserPlus className="h-3.5 w-3.5" /> Добавить
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="gap-1.5"
                          onClick={() => setImportDialogOpen(true)}
                        >
                          <Import className="h-3.5 w-3.5" /> Импорт
                        </Button>
                        {isChecking && checkProgress ? (
                          <div className="flex gap-1.5 items-center">
                            <Button size="sm" variant="outline" className="gap-1.5" disabled>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              Проверка {checkProgress.done}/{checkProgress.total}
                            </Button>
                            <Button size="sm" variant="ghost" className="gap-1" onClick={handleCancelCheck}>
                              <X className="h-3.5 w-3.5" /> Отмена
                            </Button>
                          </div>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            className="gap-1.5"
                            disabled={!activeSubGroup || activeSubGroup.contacts.length === 0}
                            title="Проверить все контакты подгруппы. Контакты без WhatsApp будут перемещены в подгруппу «— без WA»"
                            onClick={handleCheckAndSplit}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Проверить WA{activeSubGroup ? ` (${activeSubGroup.contacts.length})` : ""}
                          </Button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <CardTitle className="text-lg font-display text-muted-foreground">
                      Выберите подгруппу слева
                    </CardTitle>
                  )}
                  {activeSubGroup && filteredContacts.length > 0 && (
                    <div className="flex items-center justify-between gap-2 mt-3 rounded-md bg-muted/50 px-3 py-2">
                      <label className="flex items-center gap-2 text-sm cursor-pointer select-none">
                        <Checkbox
                          checked={allFilteredSelected ? true : selectedCount > 0 ? "indeterminate" : false}
                          onCheckedChange={toggleAllFiltered}
                        />
                        <span className="text-muted-foreground">
                          {selectedCount > 0 ? `Выбрано: ${selectedCount}` : "Выбрать все"}
                        </span>
                      </label>
                      {selectedCount > 0 && (
                        <Button variant="ghost" size="sm" className="h-7 gap-1" onClick={clearSelection}>
                          <X className="h-3.5 w-3.5" /> Сбросить
                        </Button>
                      )}
                    </div>
                  )}
                  {selectedCount > 0 && (
                    <div className="flex flex-wrap items-center gap-2 mt-2 rounded-md border bg-card px-3 py-2">
                      <Badge variant="secondary">{selectedCount}</Badge>
                      <Button
                        size="sm"
                        variant="outline"
                        className="gap-1.5"
                        disabled={isChecking}
                        title="Проверить только выбранные контакты (без перемещения)"
                        onClick={handleCheckSelected}
                      >
                        {isChecking ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        )}{" "}
                        Проверить
                      </Button>
                      <Button size="sm" variant="outline" className="gap-1.5" onClick={handleExport}>
                        <Download className="h-3.5 w-3.5" /> Экспорт CSV
                      </Button>
                      <Button size="sm" variant="outline" className="gap-1.5" onClick={handleExportXlsx}>
                        <Download className="h-3.5 w-3.5" /> Экспорт XLSX
                      </Button>
                      <Button size="sm" variant="outline" className="gap-1.5" onClick={openMoveDialog} disabled={isChecking}>
                        <ArrowRightLeft className="h-3.5 w-3.5" /> Переместить
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        className="gap-1.5"
                        disabled={isChecking}
                        onClick={() => setBulkDeleteOpen(true)}
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Удалить
                      </Button>
                    </div>
                  )}
                </CardHeader>
                <CardContent>
                  {!activeSubGroup && (
                    <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
                      <Users className="h-12 w-12 mb-3 opacity-40" />
                      <p className="text-sm">Выберите подгруппу для просмотра контактов</p>
                    </div>
                  )}
                  {activeSubGroup && filteredContacts.length === 0 && (
                    <p className="text-center text-muted-foreground py-8">
                      Контакты не найдены
                    </p>
                  )}
                  <div className="space-y-1.5">
                    {paginatedContacts.map((c, i) => (
                      <motion.div
                        key={c.id}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ delay: i * 0.02 }}
                        className={`flex items-center justify-between p-3 rounded-lg hover:bg-muted/50 transition-colors group/contact ${selectedIds.has(c.id) ? "bg-accent/50" : ""}`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <Checkbox
                            checked={selectedIds.has(c.id)}
                            onCheckedChange={() => toggleOne(c.id)}
                            onClick={(e) => e.stopPropagation()}
                          />
                          <div className="h-9 w-9 rounded-full gradient-primary flex items-center justify-center text-primary-foreground font-semibold text-xs shrink-0">
                            {c.name ? c.name.slice(0, 2).toUpperCase() : "CO"}
                          </div>
                          <div className="min-w-0">
                            <p className="font-medium text-sm truncate">
                              {c.name || `+${c.phone}`}
                            </p>
                            <p className="text-xs text-muted-foreground flex items-center gap-1">
                              <Phone className="h-3 w-3" /> +{c.phone}
                              {Object.keys(c.variables).length > 0 && (
                                <span className="ml-1 text-primary/70 truncate">
                                  ·{" "}
                                  {Object.entries(c.variables)
                                    .map(([k, v]) => `${k}=${v}`)
                                    .join(", ")}
                                </span>
                              )}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {c.whatsappStatus !== "checking" && whatsappIcon(c.whatsappStatus)}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground"
                            disabled={checkingIds.has(c.id) || isChecking}
                            onClick={() => handleCheckSingle(c.id)}
                            title={
                              checkingIds.has(c.id)
                                ? "Проверка…"
                                : c.whatsappStatus === "unknown"
                                  ? "Проверить WhatsApp"
                                  : "Проверить WhatsApp повторно"
                            }
                          >
                            {checkingIds.has(c.id) ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="h-3.5 w-3.5" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 opacity-0 group-hover/contact:opacity-100 text-destructive"
                            onClick={() => handleDeleteContact(c.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </motion.div>
                    ))}
                  </div>

                  {activeSubGroup && filteredContacts.length > 0 && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mt-4 pt-4 border-t">
                      <p className="text-xs text-muted-foreground">
                        Показано {from}–{to} из {filteredContacts.length}
                        {search.trim() && ` (поиск: "${search.trim()}")`}
                      </p>
                      <div className="flex items-center gap-2 flex-wrap">
                        <Select value={String(pageSize)} onValueChange={(v) => { setPageSize(Number(v)); setPage(1); }}>
                          <SelectTrigger className="h-8 w-[110px]">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {PAGE_SIZE_OPTIONS.map((n) => (
                              <SelectItem key={n} value={String(n)}>{n} / стр</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <div className="flex items-center gap-1">
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-8 w-8"
                            disabled={safePage <= 1}
                            onClick={() => setPage((p) => Math.max(1, Math.min(p, totalPages) - 1))}
                          >
                            <ChevronLeft className="h-4 w-4" />
                          </Button>
                          {pageNumbers.map((p, idx, arr) => {
                            const prev = arr[idx - 1];
                            const gap = prev !== undefined && p - prev > 1;
                            return (
                              <span key={p} className="flex items-center gap-1">
                                {gap && <span className="text-muted-foreground text-xs px-0.5">…</span>}
                                <Button
                                  variant={p === safePage ? "default" : "outline"}
                                  size="sm"
                                  className="h-8 min-w-8 px-2"
                                  onClick={() => setPage(p)}
                                >
                                  {p}
                                </Button>
                              </span>
                            );
                          })}
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-8 w-8"
                            disabled={safePage >= totalPages}
                            onClick={() => setPage((p) => Math.min(totalPages, Math.max(1, p) + 1))}
                          >
                            <ChevronRight className="h-4 w-4" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}
                </CardContent>
              </Card>
            </motion.div>
          </div>
        )}
      </div>

      {/* Add SubGroup Dialog */}
      <Dialog open={subGroupDialogOpen} onOpenChange={setSubGroupDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Создать подгруппу</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <Label>Название подгруппы</Label>
              <Input
                placeholder="Например: VIP клиенты"
                value={newSubGroupName}
                onChange={(e) => setNewSubGroupName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddSubGroup()}
              />
            </div>
            <Button
              onClick={handleAddSubGroup}
              disabled={createSubGroupMutation.isPending}
              className="w-full gradient-primary text-primary-foreground"
            >
              Создать
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Add Contact Dialog */}
      <Dialog open={contactDialogOpen} onOpenChange={setContactDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Добавить контакт</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <Label>Имя (необязательно)</Label>
              <Input
                placeholder="Иван Иванов"
                value={newContact.name}
                onChange={(e) => setNewContact({ ...newContact, name: e.target.value })}
              />
            </div>
            <div>
              <Label>Номер телефона (без +)</Label>
              <Input
                placeholder="79001234567"
                value={newContact.phone}
                onChange={(e) => setNewContact({ ...newContact, phone: e.target.value })}
              />
            </div>
            <div>
              <Label>Переменные (через точку с запятой ;)</Label>
              <Input
                placeholder="Москва; 10%; золотой"
                value={newContact.variables}
                onChange={(e) => setNewContact({ ...newContact, variables: e.target.value })}
              />
              <p className="text-xs text-muted-foreground mt-1">
                Будут доступны в шаблонах как field_1, field_2, field_3…
              </p>
            </div>
            <Button
              onClick={handleAddContact}
              disabled={createContactsMutation.isPending}
              className="w-full gradient-primary text-primary-foreground"
            >
              Добавить
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Import Dialog */}
      <Dialog open={importDialogOpen} onOpenChange={setImportDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="font-display">Импорт контактов</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <Label>Вставьте данные</Label>
              <Textarea
                rows={8}
                placeholder={
                  "79001234567; Москва; 10%\n79112345678; СПб; 15%\n79253456789; Казань"
                }
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                className="font-mono text-sm"
              />

              <p className="text-xs text-muted-foreground mt-1.5">
                Формат:{" "}
                <span className="font-mono text-foreground/70">
                  номер; переменная1; переменная2; …
                </span>
                <br />
                Каждый контакт на новой строке. Без знака +.
              </p>
            </div>
            <Button
              onClick={handleImport}
              disabled={createContactsMutation.isPending}
              className="w-full gradient-primary text-primary-foreground"
            >
              Импортировать
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Move Dialog */}
      <Dialog open={moveDialogOpen} onOpenChange={setMoveDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Переместить контакты ({selectedCount})</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div>
              <Label>Группа</Label>
              <Select value={moveTargetGroupId} onValueChange={(v) => { setMoveTargetGroupId(v); setMoveTargetSubGroupId(""); }}>
                <SelectTrigger><SelectValue placeholder="Выберите группу" /></SelectTrigger>
                <SelectContent>
                  {groups.map((g) => (
                    <SelectItem key={g.id} value={g.id}>{g.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Подгруппа</Label>
              <Select value={moveTargetSubGroupId} onValueChange={setMoveTargetSubGroupId}>
                <SelectTrigger><SelectValue placeholder="Выберите подгруппу" /></SelectTrigger>
                <SelectContent>
                  {moveTargetSubGroups.map((sg) => (
                    <SelectItem key={sg.id} value={sg.id}>
                      {sg.name} ({sg.contacts.length})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setMoveDialogOpen(false)}>Отмена</Button>
              <Button
                onClick={handleBulkMove}
                disabled={bulkMoveMutation.isPending || !moveTargetSubGroupId}
                className="gradient-primary text-primary-foreground"
              >
                {bulkMoveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Переместить"}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Bulk Delete Confirm */}
      <Dialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Удалить контакты?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Будет удалено контактов: {selectedCount}. Это действие нельзя отменить.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkDeleteOpen(false)}>Отмена</Button>
            <Button
              variant="destructive"
              onClick={() => bulkDeleteMutation.mutate(selectedIdList)}
              disabled={bulkDeleteMutation.isPending}
            >
              {bulkDeleteMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Удалить"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
};

export default Contacts;
