import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { WebSocketProvider } from "@/context/WebSocketContext";
import Index from "./pages/Index";
import Accounts from "./pages/Accounts";
import Contacts from "./pages/Contacts";
import Templates from "./pages/Templates";
import Campaigns from "./pages/Campaigns";
import QrGenerator from "./pages/QrGenerator";
import ProxyManagement from "./pages/ProxyManagement";
import Settings from "./pages/Settings";
import ConnectAccount from "./pages/ConnectAccount";
import JoinAccount from "./pages/JoinAccount";
import NotFound from "./pages/NotFound";
import { AuthGate } from "@/components/AuthGate";
import { ThemeProvider } from "next-themes";

const queryClient = new QueryClient();

// The dashboard sits behind a password and needs the live WebSocket; the
// shareable /connect and /join links are opened by outsiders, so it stays outside both.
const Dashboard = () => (
  <AuthGate>
    <WebSocketProvider>
      <Routes>
        <Route path="/" element={<Index />} />
        <Route path="/accounts" element={<Accounts />} />
        <Route path="/contacts" element={<Contacts />} />
        <Route path="/templates" element={<Templates />} />
        <Route path="/campaigns" element={<Campaigns />} />
        <Route path="/qr" element={<QrGenerator />} />
        <Route path="/proxies" element={<ProxyManagement />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </WebSocketProvider>
  </AuthGate>
);

const App = () => (
  <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="theme" disableTransitionOnChange>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <BrowserRouter>
          <Routes>
            <Route path="/connect/:id" element={<ConnectAccount />} />
            <Route path="/join/:key" element={<JoinAccount />} />
            <Route path="*" element={<Dashboard />} />
          </Routes>
        </BrowserRouter>
      </TooltipProvider>
    </QueryClientProvider>
  </ThemeProvider>
);

export default App;
