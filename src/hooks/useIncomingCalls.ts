import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../services/apiFetch';

export interface ActiveIncomingCall {
  id: number;
  uniqueid: string;
  direction: 'inbound' | 'outbound' | 'internal';
  status: 'ringing' | 'answered' | 'missed' | 'ended';
  callerNumber: string;
  callerName: string | null;
  ivrLanguage?: string | null;
  destination: string | null;
  queueName?: string | null;
  clientId: number | null;
  clientName: string | null;
  orderId: string | null;
  orderCode: string | null;
  startedAt: string;
  context?: {
    orderId: string;
    orderCode: string;
    orderStatus: string;
    promisedDelivery: { state: 'upcoming' | 'today' | 'overdue' | 'none'; label: string; from?: string; date?: string; days?: number } | null;
    openClaim: null | { id: string; status: string; assignedTo: string | null; reason: string };
    lastConversation: null | { channel: string; note: string; author: string; createdAt: string };
  } | null;
}

export const useIncomingCalls = (active: boolean, onEnabledChange?: (enabled: boolean) => void) => {
  const [activeCalls, setActiveCalls] = useState<ActiveIncomingCall[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});
  const enabledChangeRef = useRef(onEnabledChange);
  enabledChangeRef.current = onEnabledChange;

  useEffect(() => {
    if (!active) {
      setActiveCalls([]);
      return;
    }

    let closed = false;
    let pollTimer: number | null = null;

    const loadActive = async () => {
      try {
        const res = await apiFetch('/pbx/calls/active');
        if (!res.ok || closed) return;
        const data = await res.json().catch(() => ({}));
        if (!closed && typeof data.enabled === 'boolean') {
          enabledChangeRef.current?.(data.enabled);
        }
        if (!closed && Array.isArray(data.active)) {
          setActiveCalls(data.active);
        }
      } catch {
        // Los errores transitorios de red no deben cerrar las alertas activas.
      }
    };

    void loadActive();

    let source: EventSource | null = null;
    const startPolling = () => {
      if (pollTimer || closed) return;
      pollTimer = window.setInterval(() => {
        void loadActive();
      }, 5000);
    };

    if (typeof EventSource !== 'undefined') {
      source = new EventSource('/api/pbx/stream', { withCredentials: true });
      source.onopen = () => {
        if (pollTimer) {
          window.clearInterval(pollTimer);
          pollTimer = null;
        }
      };
      source.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data);
          if (typeof parsed.enabled === 'boolean') {
            enabledChangeRef.current?.(parsed.enabled);
          }
          if (Array.isArray(parsed.active)) {
            setActiveCalls(parsed.active);
            void loadActive();
          }
        } catch {
          // Ignorar tramas SSE mal formadas.
        }
      };
      source.onerror = () => startPolling();
    } else {
      startPolling();
    }

    return () => {
      closed = true;
      source?.close();
      if (pollTimer) window.clearInterval(pollTimer);
    };
  }, [active]);

  const dismissCall = useCallback((uniqueid: string) => {
    setDismissedIds((current) => ({ ...current, [uniqueid]: true }));
  }, []);

  return {
    activeCalls: activeCalls.filter((call) => !dismissedIds[call.uniqueid]),
    dismissCall,
  };
};
