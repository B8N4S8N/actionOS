import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Edit3,
  History,
  Loader2,
  MapPin,
  Minus,
  Package,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import { Html5Qrcode } from 'html5-qrcode';
import { useAuthSafe } from '../contexts/AuthContext';
import { apiFetch } from '../lib/api';

export interface InventoryItem {
  id: string;
  organization_id?: string;
  location_id: string | null;
  facility_id?: string | null;
  location_name?: string | null;
  category: string;
  item_name: string;
  quantity: number;
  unit: string;
  low_stock_limit: number;
  min_threshold?: number;
  is_low_stock?: boolean;
  qr_data?: string | null;
  brought_by?: string | null;
  last_updated?: string | null;
}

export interface InventoryTransactionItem {
  id: string;
  item_name?: string;
  quantity_change?: number;
  qty?: number;
  delta?: number;
  previous_quantity?: number;
  new_quantity?: number;
  unit?: string;
}

export interface InventoryTransaction {
  id: string;
  location_id?: string | null;
  location_name?: string | null;
  created_at: string;
  staff_id: string;
  staff_name?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  use_case?: string | null;
  type: 'IN' | 'OUT' | 'USE' | 'ADJUST';
  items_json: string;
  items?: InventoryTransactionItem[];
}

interface FacilityOption {
  id: string;
  name: string;
  type?: string | null;
}

interface ClientOption {
  id: string;
  firstName: string;
  lastName: string;
}

interface ReorderAlert {
  item_name: string;
  days_left?: number;
  message: string;
}

interface ProposalRow {
  rowKey: string;
  itemId: string;
  itemName: string;
  qty: number;
  matched: boolean;
  currentQuantity: number | null;
  unit: string;
  included: boolean;
}

interface BatchReviewState {
  mode: 'vision_proposal' | 'manual_fallback';
  notice: string | null;
  rows: ProposalRow[];
  unknown: Array<{ description: string }>;
  movementType: 'OUT' | 'IN' | 'USE';
}

interface ParsedApiError {
  message: string;
  code?: string;
  details?: Record<string, unknown> | Array<{ path?: string; message?: string }>;
}

async function parseApiError(res: Response, fallbackMessage: string): Promise<ParsedApiError> {
  try {
    const data = (await res.json()) as {
      error?: string;
      code?: string;
      details?: Record<string, unknown> | Array<{ path?: string; message?: string }>;
    };

    if (data.code === 'INSUFFICIENT_STOCK') {
      const detailsObj =
        data.details && !Array.isArray(data.details) ? data.details : undefined;
      const available = detailsObj?.available;
      const requested = detailsObj?.requested;
      const unit = typeof detailsObj?.unit === 'string' ? ` ${detailsObj.unit}` : '';
      const baseMsg =
        data.error ||
        (available !== undefined
          ? `Insufficient stock: requested ${requested ?? ''}, only ${available}${unit} available.`
          : 'Insufficient stock for this withdrawal.');
      return { message: baseMsg, code: data.code, details: data.details };
    }

    if (data.code === 'VALIDATION_ERROR' && Array.isArray(data.details) && data.details.length > 0) {
      const firstIssues = data.details
        .slice(0, 3)
        .map((d) => (d.path ? `${d.path}: ${d.message}` : d.message))
        .filter(Boolean)
        .join('; ');
      return {
        message: firstIssues || data.error || fallbackMessage,
        code: data.code,
        details: data.details,
      };
    }

    return {
      message: data.error || fallbackMessage,
      code: data.code,
      details: data.details,
    };
  } catch {
    return { message: `${fallbackMessage} (HTTP ${res.status})` };
  }
}

function makeRowKey(): string {
  return `row_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export default function InventorySystem() {
  const auth = useAuthSafe();
  const canWrite = !auth.isProvisioned || auth.hasCapability('inventory:write');

  // Facility scoping state (never hardcoded to 'loc1')
  const [facilities, setFacilities] = useState<FacilityOption[]>([]);
  const [selectedFacilityId, setSelectedFacilityId] = useState<string>(
    () => auth.siteId ?? auth.facilityIds[0] ?? ''
  );

  // Domain data state
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [transactions, setTransactions] = useState<InventoryTransaction[]>([]);
  const [clients, setClients] = useState<ClientOption[]>([]);
  const [activeTab, setActiveTab] = useState<'stock' | 'history' | 'reorder'>('stock');

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [lowStockOnly, setLowStockOnly] = useState(false);

  // Loading & feedback states
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  // Single-item atomic movement modal (Check Out / Restock)
  const [showCheckout, setShowCheckout] = useState(false);
  const [checkoutItem, setCheckoutItem] = useState<InventoryItem | null>(null);
  const [checkoutQty, setCheckoutQty] = useState(1);
  const [movementType, setMovementType] = useState<'OUT' | 'IN' | 'USE'>('OUT');
  const [checkoutType, setCheckoutType] = useState<'Resident' | 'Facility'>('Facility');
  const [selectedClient, setSelectedClient] = useState('');
  const [useCase, setUseCase] = useState('');

  // Vision & QR camera states
  const [isScanningQR, setIsScanningQR] = useState(false);
  const [isPileScanning, setIsPileScanning] = useState(false);
  const [isProcessingVision, setIsProcessingVision] = useState(false);
  const [batchReview, setBatchReview] = useState<BatchReviewState | null>(null);

  // Camera & QR resource refs
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const qrScannerRef = useRef<Html5Qrcode | null>(null);
  const qrStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const qrSessionIdRef = useRef(0);
  const cameraSessionIdRef = useRef(0);
  const isMountedRef = useRef(true);

  // Reorder Intelligence
  const [reorderAlerts, setReorderAlerts] = useState<ReorderAlert[]>([]);
  const [reorderNotice, setReorderNotice] = useState<string | null>(null);
  const [isAnalyzingReorder, setIsAnalyzingReorder] = useState(false);

  // Add Inventory modal
  const [showAddInventory, setShowAddInventory] = useState(false);
  const [newInventory, setNewInventory] = useState({
    item_name: '',
    category: 'Facility',
    quantity: 0,
    unit: 'pcs',
    location_id: '',
    brought_by: '',
    low_stock_limit: 10,
    qr_data: '',
  });

  // Edit Item metadata modal
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [editForm, setEditForm] = useState({
    item_name: '',
    category: 'Facility',
    unit: 'pcs',
    low_stock_limit: 10,
    qr_data: '',
    brought_by: '',
  });

  const activeWriteFacilityId = useMemo(() => {
    if (selectedFacilityId && selectedFacilityId !== 'ALL') {
      return selectedFacilityId;
    }
    if (auth.siteId) return auth.siteId;
    if (facilities.length > 0) return facilities[0].id;
    return auth.facilityIds[0] ?? '';
  }, [selectedFacilityId, auth.siteId, auth.facilityIds, facilities]);

  const stopCamera = useCallback(() => {
    cameraSessionIdRef.current += 1;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors during cleanup
        }
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const stopQrScanner = useCallback(async () => {
    qrSessionIdRef.current += 1;

    if (qrStartTimerRef.current !== null) {
      clearTimeout(qrStartTimerRef.current);
      qrStartTimerRef.current = null;
    }

    const scanner = qrScannerRef.current;
    qrScannerRef.current = null;

    if (scanner) {
      try {
        const stopResult = scanner.stop();
        await Promise.resolve(stopResult).catch(() => undefined);
      } catch {
        // Scanner may not have entered scanning state yet
      }
      try {
        scanner.clear();
      } catch {
        // Ignore clear errors if DOM container was already removed
      }
    }

    // Belt-and-suspenders: release any video stream tracks still attached inside #qr-reader
    if (typeof document !== 'undefined') {
      const container = document.getElementById('qr-reader');
      if (container) {
        const videos = container.querySelectorAll('video');
        videos.forEach((video) => {
          const mediaStream = video.srcObject as MediaStream | null;
          if (mediaStream && typeof mediaStream.getTracks === 'function') {
            mediaStream.getTracks().forEach((track) => {
              try {
                track.stop();
              } catch {
                // Ignore
              }
            });
          }
          video.srcObject = null;
        });
      }
    }
  }, []);

  // Ensure zero leaked MediaStream or Html5Qrcode instances on unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      stopCamera();
      void stopQrScanner();
    };
  }, [stopCamera, stopQrScanner]);

  // Load accessible facilities from backend (fallback to auth context facilityIds)
  useEffect(() => {
    let cancelled = false;

    const loadFacilities = async () => {
      try {
        const res = await apiFetch('/api/admin/locations');
        if (!cancelled && res.ok) {
          const data = (await res.json()) as FacilityOption[];
          if (Array.isArray(data) && data.length > 0) {
            setFacilities(data);
            setSelectedFacilityId((prev) => {
              if (prev && (prev === 'ALL' || data.some((f) => f.id === prev))) {
                return prev;
              }
              if (auth.siteId && data.some((f) => f.id === auth.siteId)) {
                return auth.siteId;
              }
              return data[0].id;
            });
            return;
          }
        }
      } catch {
        // Fallback to auth context below
      }

      if (!cancelled) {
        const fallbackIds = Array.from(
          new Set([auth.siteId, ...auth.facilityIds].filter((id): id is string => Boolean(id)))
        );
        const fallbackFacilities = fallbackIds.map((id) => ({ id, name: id }));
        setFacilities(fallbackFacilities);
        if (fallbackFacilities.length > 0) {
          setSelectedFacilityId((prev) => prev || fallbackFacilities[0].id);
        }
      }
    };

    void loadFacilities();
    return () => {
      cancelled = true;
    };
  }, [auth.siteId, auth.facilityIds]);

  const fetchData = useCallback(
    async (signal?: AbortSignal) => {
      setIsLoadingData(true);
      setBannerError(null);

      const queryParams = new URLSearchParams();
      if (selectedFacilityId && selectedFacilityId !== 'ALL') {
        queryParams.set('location_id', selectedFacilityId);
      }
      const suffix = queryParams.toString() ? `?${queryParams.toString()}` : '';

      try {
        const [invRes, txRes] = await Promise.all([
          apiFetch(`/api/inventory${suffix}`, { signal }),
          apiFetch(`/api/inventory/transactions${suffix}`, { signal }),
        ]);

        if (signal?.aborted || !isMountedRef.current) return;

        if (!invRes.ok) {
          const err = await parseApiError(invRes, 'Failed to load inventory items.');
          setBannerError(err.message);
          setItems([]);
        } else {
          const invData = (await invRes.json()) as InventoryItem[];
          setItems(Array.isArray(invData) ? invData : []);
        }

        if (!txRes.ok) {
          const err = await parseApiError(txRes, 'Failed to load transaction history.');
          setBannerError((prev) => prev ?? err.message);
          setTransactions([]);
        } else {
          const txData = (await txRes.json()) as InventoryTransaction[];
          setTransactions(Array.isArray(txData) ? txData : []);
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
        if (isMountedRef.current) {
          setBannerError(
            err instanceof Error ? err.message : 'Unable to reach inventory service.'
          );
        }
      } finally {
        if (!signal?.aborted && isMountedRef.current) {
          setIsLoadingData(false);
        }
      }
    },
    [selectedFacilityId]
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchData(controller.signal);
    return () => {
      controller.abort();
    };
  }, [fetchData]);

  // Fetch residents for optional Resident Checkout (gracefully skip if user lacks client:read)
  useEffect(() => {
    if (auth.isProvisioned && !auth.hasCapability('client:read')) {
      setClients([]);
      return;
    }

    let cancelled = false;
    const loadClients = async () => {
      try {
        const res = await apiFetch('/api/clients');
        if (!cancelled && res.ok) {
          const data = (await res.json()) as ClientOption[];
          if (Array.isArray(data)) {
            setClients(data);
          }
        }
      } catch {
        // Non-blocking: Facility Use checkout remains available
      }
    };

    void loadClients();
    return () => {
      cancelled = true;
    };
  }, [auth]);

  const openManualBatchEntry = useCallback(
    (notice: string | null) => {
      stopCamera();
      void stopQrScanner();
      setIsPileScanning(false);
      setIsScanningQR(false);
      setModalError(null);

      const firstItem = items[0] ?? null;
      setBatchReview({
        mode: 'manual_fallback',
        notice,
        rows: [
          {
            rowKey: makeRowKey(),
            itemId: firstItem?.id ?? '',
            itemName: firstItem?.item_name ?? '',
            qty: 1,
            matched: Boolean(firstItem),
            currentQuantity: firstItem?.quantity ?? null,
            unit: firstItem?.unit ?? 'pcs',
            included: true,
          },
        ],
        unknown: [],
        movementType: 'OUT',
      });
    },
    [items, stopCamera, stopQrScanner]
  );

  const startCamera = useCallback(async () => {
    await stopQrScanner();
    setIsScanningQR(false);
    stopCamera();

    const sessionId = cameraSessionIdRef.current;

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      openManualBatchEntry(
        'Camera access is not supported in this browser. Switched to manual batch stock entry.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });

      if (!isMountedRef.current || cameraSessionIdRef.current !== sessionId) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      const reason = err instanceof Error ? err.message : 'Camera permission denied';
      openManualBatchEntry(
        `Could not access camera (${reason}). You can enter items manually below.`
      );
    }
  }, [openManualBatchEntry, stopCamera, stopQrScanner]);

  const openPileScan = () => {
    setBannerError(null);
    setBannerSuccess(null);
    setModalError(null);
    setIsPileScanning(true);
    void startCamera();
  };

  const closePileScan = () => {
    stopCamera();
    setIsPileScanning(false);
  };

  const capturePileScan = async () => {
    if (!videoRef.current) return;

    if (!activeWriteFacilityId) {
      closePileScan();
      openManualBatchEntry('Select a facility before scanning, or enter items manually.');
      return;
    }

    setIsProcessingVision(true);
    setModalError(null);

    const canvas = document.createElement('canvas');
    canvas.width = videoRef.current.videoWidth || 640;
    canvas.height = videoRef.current.videoHeight || 480;
    const ctx = canvas.getContext('2d');

    if (!ctx) {
      setIsProcessingVision(false);
      closePileScan();
      openManualBatchEntry('Unable to capture video frame. Switched to manual stock entry.');
      return;
    }

    try {
      ctx.drawImage(videoRef.current, 0, 0, canvas.width, canvas.height);
    } catch {
      // jsdom or unready video element fallback still produces valid data URL
    }

    const base64Image = canvas.toDataURL('image/jpeg', 0.8);

    try {
      const res = await apiFetch('/api/inventory/vision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_base64: base64Image,
          location_id: activeWriteFacilityId,
        }),
      });

      stopCamera();
      setIsPileScanning(false);

      if (!res.ok) {
        const err = await parseApiError(res, 'AI vision service is currently unavailable.');
        openManualBatchEntry(
          `AI vision unavailable: ${err.message} Switched to manual stock entry so you can still record inventory.`
        );
        return;
      }

      const data = (await res.json()) as {
        recognized?: Array<{
          name: string;
          qty: number;
          item_id?: string | null;
          current_quantity?: number | null;
          unit?: string | null;
        }>;
        unknown?: Array<{ description: string }>;
      };

      const recognizedRows: ProposalRow[] = (data.recognized ?? []).map((entry) => {
        const matchedItem =
          (entry.item_id ? items.find((i) => i.id === entry.item_id) : undefined) ??
          items.find((i) => i.item_name.toLowerCase() === entry.name.toLowerCase());

        return {
          rowKey: makeRowKey(),
          itemId: matchedItem?.id ?? entry.item_id ?? '',
          itemName: matchedItem?.item_name ?? entry.name,
          qty: Math.max(1, Math.round(Number(entry.qty) || 1)),
          matched: Boolean(matchedItem),
          currentQuantity: matchedItem?.quantity ?? entry.current_quantity ?? null,
          unit: matchedItem?.unit ?? entry.unit ?? 'pcs',
          included: Boolean(matchedItem),
        };
      });

      const unknownList = Array.isArray(data.unknown) ? data.unknown : [];

      if (recognizedRows.length === 0 && unknownList.length === 0) {
        openManualBatchEntry(
          'AI vision did not detect any inventory items in that photo. Enter items manually below.'
        );
        return;
      }

      setBatchReview({
        mode: 'vision_proposal',
        notice:
          'Review and edit the AI-proposed items below. Stock is only updated after you click Confirm & Commit.',
        rows: recognizedRows,
        unknown: unknownList,
        movementType: 'OUT',
      });
    } catch (err) {
      stopCamera();
      setIsPileScanning(false);
      const msg = err instanceof Error ? err.message : 'Network error';
      openManualBatchEntry(
        `AI vision request failed (${msg}). Switched to manual stock entry.`
      );
    } finally {
      if (isMountedRef.current) {
        setIsProcessingVision(false);
      }
    }
  };

  const closeQRScan = useCallback(() => {
    void stopQrScanner();
    setIsScanningQR(false);
  }, [stopQrScanner]);

  const handleQRScan = () => {
    setBannerError(null);
    setBannerSuccess(null);
    setModalError(null);
    stopCamera();
    setIsPileScanning(false);
    void stopQrScanner();

    setIsScanningQR(true);
    const sessionId = qrSessionIdRef.current + 1;
    qrSessionIdRef.current = sessionId;

    qrStartTimerRef.current = setTimeout(() => {
      qrStartTimerRef.current = null;
      if (!isMountedRef.current || qrSessionIdRef.current !== sessionId) {
        return;
      }

      let html5QrCode: Html5Qrcode;
      try {
        html5QrCode = new Html5Qrcode('qr-reader');
      } catch (err) {
        setIsScanningQR(false);
        setBannerError(
          err instanceof Error
            ? `Unable to initialize QR scanner: ${err.message}`
            : 'Unable to initialize QR scanner.'
        );
        return;
      }

      qrScannerRef.current = html5QrCode;

      void html5QrCode
        .start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 250, height: 250 } },
          (decodedText) => {
            if (qrSessionIdRef.current !== sessionId) return;
            void stopQrScanner();
            setIsScanningQR(false);

            const foundItem = items.find(
              (i) => i.qr_data === decodedText || i.id === decodedText
            );
            if (foundItem) {
              setCheckoutItem(foundItem);
              setCheckoutQty(1);
              setMovementType('OUT');
              setModalError(null);
              setShowCheckout(true);
            } else {
              setBannerError(
                `No inventory item matched QR code "${decodedText}" in the selected facility.`
              );
            }
          },
          () => {
            // Frame decode miss — expected while aiming camera
          }
        )
        .then(() => {
          // If modal closed or component unmounted while start() was resolving, immediately stop
          if (!isMountedRef.current || qrSessionIdRef.current !== sessionId) {
            void Promise.resolve(html5QrCode.stop()).catch(() => undefined);
            try {
              html5QrCode.clear();
            } catch {
              // Ignore
            }
          }
        })
        .catch((err: unknown) => {
          if (qrScannerRef.current === html5QrCode) {
            qrScannerRef.current = null;
          }
          if (!isMountedRef.current || qrSessionIdRef.current !== sessionId) {
            return;
          }
          setIsScanningQR(false);
          setBannerError(
            err instanceof Error
              ? `Failed to start QR scanner: ${err.message}`
              : 'Failed to start QR scanner. Please select an item directly from the list.'
          );
        });
    }, 50);
  };

  const submitTransaction = async (
    itemsList: Array<{ id: string; qty: number }>,
    txType: 'OUT' | 'IN' | 'USE'
  ) => {
    setModalError(null);
    setBannerError(null);

    if (itemsList.length === 0) {
      setModalError('Select at least one valid inventory item with quantity >= 1.');
      return;
    }

    if (itemsList.some((entry) => !entry.id || !Number.isFinite(entry.qty) || entry.qty <= 0)) {
      setModalError('Every item must have a valid selection and a positive quantity.');
      return;
    }

    if (txType !== 'IN') {
      if (checkoutType === 'Resident' && !selectedClient) {
        setModalError('Please select a resident for resident checkout.');
        return;
      }
      if (checkoutType === 'Facility' && !useCase.trim()) {
        setModalError('Please enter a facility use case or note.');
        return;
      }
    }

    const payload = {
      client_id: txType !== 'IN' && checkoutType === 'Resident' ? selectedClient : null,
      use_case:
        txType === 'IN'
          ? useCase.trim() || 'Restock / Check-In'
          : checkoutType === 'Facility'
            ? useCase.trim()
            : null,
      location_id:
        selectedFacilityId && selectedFacilityId !== 'ALL' ? selectedFacilityId : undefined,
      type: txType,
      items: itemsList.map((i) => ({ id: i.id, quantity_change: i.qty })),
    };

    setIsSubmitting(true);
    try {
      const res = await apiFetch('/api/inventory/transaction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await parseApiError(res, 'Failed to record inventory transaction.');
        setModalError(err.message);
        if (err.code === 'INSUFFICIENT_STOCK') {
          // Immediately refresh stock counts so the user sees the true live quantity
          void fetchData();
        }
        return;
      }

      setShowCheckout(false);
      setCheckoutItem(null);
      setBatchReview(null);
      setUseCase('');
      setSelectedClient('');
      setModalError(null);
      setBannerSuccess(
        txType === 'IN'
          ? 'Stock check-in recorded and audited.'
          : 'Stock checkout recorded and audited.'
      );
      await fetchData();
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Network error submitting stock transaction.'
      );
    } finally {
      if (isMountedRef.current) {
        setIsSubmitting(false);
      }
    }
  };

  const analyzeReorder = async () => {
    setIsAnalyzingReorder(true);
    setReorderNotice(null);
    try {
      const res = await apiFetch('/api/inventory/reorder-intelligence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          selectedFacilityId && selectedFacilityId !== 'ALL'
            ? { location_id: selectedFacilityId }
            : {}
        ),
      });

      if (!res.ok) {
        const err = await parseApiError(res, 'AI forecast is currently unavailable.');
        setReorderNotice(err.message);
        setReorderAlerts([]);
        return;
      }

      const data = (await res.json()) as ReorderAlert[];
      setReorderAlerts(Array.isArray(data) ? data : []);
    } catch (err) {
      setReorderNotice(
        err instanceof Error
          ? `AI forecast failed: ${err.message}`
          : 'AI forecast is currently unavailable.'
      );
    } finally {
      if (isMountedRef.current) {
        setIsAnalyzingReorder(false);
      }
    }
  };

  const openAddInventoryModal = (prefillName = '') => {
    setModalError(null);
    setNewInventory({
      item_name: prefillName,
      category: 'Facility',
      quantity: 0,
      unit: 'pcs',
      location_id: activeWriteFacilityId,
      brought_by: '',
      low_stock_limit: 10,
      qr_data: '',
    });
    setShowAddInventory(true);
  };

  const handleAddInventory = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);

    const targetFacility = newInventory.location_id || activeWriteFacilityId;
    if (!targetFacility) {
      setModalError('Please select a facility for this inventory item.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await apiFetch('/api/inventory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...newInventory,
          location_id: targetFacility,
        }),
      });

      if (!res.ok) {
        const err = await parseApiError(res, 'Failed to create inventory item.');
        setModalError(err.message);
        return;
      }

      setShowAddInventory(false);
      setBannerSuccess(`Added "${newInventory.item_name.trim()}" to inventory.`);
      await fetchData();
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Network error while creating item.'
      );
    } finally {
      if (isMountedRef.current) {
        setIsSubmitting(false);
      }
    }
  };

  const openEditItemModal = (item: InventoryItem) => {
    setModalError(null);
    setEditingItem(item);
    setEditForm({
      item_name: item.item_name,
      category: item.category || 'Facility',
      unit: item.unit || 'pcs',
      low_stock_limit: item.low_stock_limit ?? item.min_threshold ?? 10,
      qr_data: item.qr_data ?? '',
      brought_by: item.brought_by ?? '',
    });
  };

  const handleUpdateItemMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem) return;

    setModalError(null);
    setIsSubmitting(true);
    try {
      const res = await apiFetch(`/api/inventory/${editingItem.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editForm),
      });

      if (!res.ok) {
        const err = await parseApiError(res, 'Failed to update inventory item.');
        setModalError(err.message);
        return;
      }

      setEditingItem(null);
      setBannerSuccess(`Updated "${editForm.item_name.trim()}" details.`);
      await fetchData();
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Network error updating item details.'
      );
    } finally {
      if (isMountedRef.current) {
        setIsSubmitting(false);
      }
    }
  };

  const handleTabSwitch = (tab: 'stock' | 'history' | 'reorder') => {
    stopCamera();
    void stopQrScanner();
    setIsPileScanning(false);
    setIsScanningQR(false);
    setActiveTab(tab);
  };

  const categories = useMemo(() => {
    const unique = new Set<string>(['Facility', 'Donation', 'Food']);
    items.forEach((item) => {
      if (item.category) unique.add(item.category);
    });
    return Array.from(unique);
  }, [items]);

  const lowStockItems = useMemo(
    () =>
      items.filter(
        (item) => item.is_low_stock ?? item.quantity <= (item.low_stock_limit ?? 10)
      ),
    [items]
  );

  const filteredItems = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      const isLow = item.is_low_stock ?? item.quantity <= (item.low_stock_limit ?? 10);
      if (lowStockOnly && !isLow) return false;
      if (categoryFilter !== 'ALL' && item.category !== categoryFilter) return false;
      if (query) {
        const haystack = `${item.item_name} ${item.category} ${item.qr_data ?? ''} ${
          item.location_name ?? ''
        }`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }, [items, lowStockOnly, categoryFilter, searchQuery]);

  const updateProposalRow = (rowKey: string, patch: Partial<ProposalRow>) => {
    setBatchReview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: prev.rows.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row)),
      };
    });
  };

  const removeProposalRow = (rowKey: string) => {
    setBatchReview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: prev.rows.filter((row) => row.rowKey !== rowKey),
      };
    });
  };

  const addManualProposalRow = () => {
    const firstItem = items[0] ?? null;
    setBatchReview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: [
          ...prev.rows,
          {
            rowKey: makeRowKey(),
            itemId: firstItem?.id ?? '',
            itemName: firstItem?.item_name ?? '',
            qty: 1,
            matched: Boolean(firstItem),
            currentQuantity: firstItem?.quantity ?? null,
            unit: firstItem?.unit ?? 'pcs',
            included: true,
          },
        ],
      };
    });
  };

  return (
    <div className="bg-white rounded-3xl shadow-sm border border-zinc-200 overflow-hidden flex flex-col h-[800px] max-h-[85vh]">
      {/* Header & Tabs */}
      <div className="p-6 border-b border-zinc-100 bg-zinc-50">
        <div className="flex flex-wrap justify-between items-center gap-4 mb-4">
          <div>
            <h2 className="text-2xl font-bold text-zinc-900 flex items-center gap-2">
              <Package className="w-6 h-6 text-blue-600" />
              Inventory System
            </h2>
            {facilities.length > 0 && (
              <div className="mt-2 flex items-center gap-2">
                <MapPin className="w-4 h-4 text-zinc-400" />
                <label htmlFor="inventory-facility-select" className="sr-only">
                  Facility
                </label>
                <select
                  id="inventory-facility-select"
                  aria-label="Facility"
                  value={selectedFacilityId}
                  onChange={(e) => {
                    setSelectedFacilityId(e.target.value);
                    setBannerError(null);
                    setBannerSuccess(null);
                  }}
                  className="bg-white border border-zinc-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-zinc-700"
                >
                  {facilities.length > 1 && (
                    <option value="ALL">All Accessible Facilities</option>
                  )}
                  {facilities.map((facility) => (
                    <option key={facility.id} value={facility.id}>
                      {facility.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void fetchData()}
                  aria-label="Refresh inventory"
                  className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-200/70 transition-colors"
                >
                  <RefreshCw size={14} className={isLoadingData ? 'animate-spin' : ''} />
                </button>
              </div>
            )}
          </div>

          {canWrite && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => openAddInventoryModal()}
                className="bg-blue-600 text-white px-4 py-2 rounded-xl text-sm font-bold flex items-center gap-2 hover:bg-blue-700 transition-colors shadow-sm"
              >
                <Plus size={18} /> Add Item
              </button>
              <button
                type="button"
                onClick={openPileScan}
                className="bg-purple-600 text-white px-4 py-2 rounded-xl text-sm font-bold flex items-center gap-2 hover:bg-purple-700 transition-colors shadow-sm"
              >
                <Camera size={18} /> Pile Scan
              </button>
              <button
                type="button"
                onClick={handleQRScan}
                className="bg-zinc-900 text-white px-4 py-2 rounded-xl text-sm font-bold flex items-center gap-2 hover:bg-zinc-800 transition-colors shadow-sm"
              >
                <QrCode size={18} /> Scan QR
              </button>
              <button
                type="button"
                onClick={() => openManualBatchEntry(null)}
                className="bg-white border border-zinc-200 text-zinc-700 px-3 py-2 rounded-xl text-sm font-bold hover:bg-zinc-100 transition-colors"
              >
                Manual Batch
              </button>
            </div>
          )}
        </div>

        {/* Status Banners */}
        {bannerError && (
          <div
            role="alert"
            className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-sm flex items-start justify-between gap-3"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
              <span>{bannerError}</span>
            </div>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              aria-label="Dismiss error"
              className="text-red-500 hover:text-red-700"
            >
              <X size={16} />
            </button>
          </div>
        )}

        {bannerSuccess && (
          <div
            role="status"
            className="mb-4 p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm flex items-start justify-between gap-3"
          >
            <div className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-emerald-600" />
              <span>{bannerSuccess}</span>
            </div>
            <button
              type="button"
              onClick={() => setBannerSuccess(null)}
              aria-label="Dismiss notification"
              className="text-emerald-600 hover:text-emerald-800"
            >
              <X size={16} />
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex gap-2 overflow-x-auto pb-1">
            {(['stock', 'history', 'reorder'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => handleTabSwitch(tab)}
                className={`px-4 py-2 rounded-lg text-sm font-bold capitalize whitespace-nowrap transition-colors flex items-center gap-1.5 ${
                  activeTab === tab
                    ? 'bg-blue-100 text-blue-700'
                    : 'text-zinc-500 hover:bg-zinc-100'
                }`}
              >
                {tab === 'history' && <History size={14} />}
                {tab === 'reorder' ? `Low Stock (${lowStockItems.length})` : tab}
              </button>
            ))}
          </div>

          {activeTab === 'stock' && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  placeholder="Search items or QR..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="bg-white border border-zinc-200 rounded-lg pl-9 pr-3 py-1.5 text-sm text-zinc-700 w-48"
                />
              </div>
              <select
                aria-label="Category filter"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="bg-white border border-zinc-200 rounded-lg px-3 py-1.5 text-sm text-zinc-700"
              >
                <option value="ALL">All Categories</option>
                {categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setLowStockOnly((prev) => !prev)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                  lowStockOnly
                    ? 'bg-red-100 border-red-300 text-red-800'
                    : 'bg-white border-zinc-200 text-zinc-600 hover:bg-zinc-100'
                }`}
              >
                Low Stock Only ({lowStockItems.length})
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main Content Area */}
      <div className="flex-1 overflow-y-auto p-6 bg-zinc-50/30">
        {isLoadingData ? (
          <div className="flex flex-col items-center justify-center py-16 text-zinc-500">
            <Loader2 className="w-8 h-8 animate-spin mb-3 text-blue-600" />
            <p className="text-sm font-medium">Loading facility inventory...</p>
          </div>
        ) : (
          <>
            {/* Stock Tab */}
            {activeTab === 'stock' && (
              <>
                {filteredItems.length === 0 ? (
                  <div className="text-center py-14 text-zinc-500">
                    <Package className="w-10 h-10 mx-auto mb-3 text-zinc-300" />
                    <p className="font-semibold text-zinc-700">No inventory items found</p>
                    <p className="text-sm mt-1">
                      {items.length === 0
                        ? 'Add your first item for this facility to begin tracking stock.'
                        : 'Try clearing your search or category filter.'}
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {filteredItems.map((item) => {
                      const threshold = item.low_stock_limit ?? item.min_threshold ?? 10;
                      const isLow = item.is_low_stock ?? item.quantity <= threshold;
                      return (
                        <div
                          key={item.id}
                          className={`p-4 rounded-2xl border ${
                            isLow ? 'bg-red-50 border-red-200' : 'bg-white border-zinc-200'
                          } shadow-sm flex flex-col justify-between`}
                        >
                          <div>
                            <div className="flex justify-between items-start gap-2 mb-1">
                              <h3 className="font-bold text-zinc-900 text-lg">
                                {item.item_name}
                              </h3>
                              <div className="flex items-center gap-1.5">
                                {isLow && (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-700">
                                    <AlertTriangle className="w-3.5 h-3.5" /> Low
                                  </span>
                                )}
                                {canWrite && (
                                  <button
                                    type="button"
                                    onClick={() => openEditItemModal(item)}
                                    aria-label={`Edit ${item.item_name}`}
                                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors"
                                  >
                                    <Edit3 size={15} />
                                  </button>
                                )}
                              </div>
                            </div>
                            <p className="text-xs text-zinc-500 uppercase tracking-wider font-semibold">
                              {item.category}
                              {item.location_name ? ` • ${item.location_name}` : ''}
                            </p>
                            <p className="text-xs text-zinc-400 mt-1">
                              Alert threshold: {threshold} {item.unit}
                              {item.qr_data ? ` • QR: ${item.qr_data}` : ''}
                            </p>
                          </div>

                          <div className="mt-4 flex items-end justify-between">
                            <div>
                              <span
                                className={`text-3xl font-black ${
                                  isLow ? 'text-red-600' : 'text-zinc-900'
                                }`}
                              >
                                {item.quantity}
                              </span>
                              <span className="text-sm text-zinc-500 ml-1">{item.unit}</span>
                            </div>

                            {canWrite && (
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  aria-label={`Restock ${item.item_name}`}
                                  onClick={() => {
                                    setCheckoutItem(item);
                                    setCheckoutQty(1);
                                    setMovementType('IN');
                                    setModalError(null);
                                    setShowCheckout(true);
                                  }}
                                  className="w-9 h-9 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center hover:bg-emerald-200 transition-colors"
                                >
                                  <Plus size={16} />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Check out ${item.item_name}`}
                                  onClick={() => {
                                    setCheckoutItem(item);
                                    setCheckoutQty(1);
                                    setMovementType('OUT');
                                    setModalError(null);
                                    setShowCheckout(true);
                                  }}
                                  className="w-9 h-9 rounded-full bg-zinc-100 text-zinc-700 flex items-center justify-center hover:bg-zinc-200 transition-colors"
                                >
                                  <Minus size={16} />
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {/* History Tab */}
            {activeTab === 'history' && (
              <div className="space-y-3">
                {transactions.length === 0 ? (
                  <div className="text-center py-12 text-zinc-500">
                    No inventory transactions recorded for this facility yet.
                  </div>
                ) : (
                  transactions.map((tx) => {
                    const lineItems: InventoryTransactionItem[] =
                      Array.isArray(tx.items) && tx.items.length > 0
                        ? tx.items
                        : (() => {
                            try {
                              return JSON.parse(tx.items_json || '[]');
                            } catch {
                              return [];
                            }
                          })();

                    return (
                      <div
                        key={tx.id}
                        className="bg-white p-4 rounded-xl border border-zinc-200 shadow-sm flex flex-wrap items-center justify-between gap-3"
                      >
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                                tx.type === 'IN'
                                  ? 'bg-emerald-100 text-emerald-700'
                                  : 'bg-amber-100 text-amber-700'
                              }`}
                            >
                              {tx.type}
                            </span>
                            <span className="text-sm font-bold text-zinc-900">
                              {tx.client_name
                                ? `Resident: ${tx.client_name}`
                                : tx.client_id
                                  ? 'Resident Checkout'
                                  : tx.use_case || 'Facility Movement'}
                            </span>
                            {tx.location_name && (
                              <span className="text-xs text-zinc-500">
                                • {tx.location_name}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-zinc-500">
                            {new Date(tx.created_at).toLocaleString()} • Staff:{' '}
                            {tx.staff_name || `${tx.staff_id.substring(0, 12)}`}
                          </p>
                        </div>

                        <div className="text-right">
                          {lineItems.map((line, i) => {
                            const displayName =
                              line.item_name ||
                              items.find((inv) => inv.id === line.id)?.item_name ||
                              'Item';
                            const qtyDisplay = line.quantity_change ?? line.qty ?? 0;
                            return (
                              <div key={`${tx.id}-${i}`} className="text-sm font-medium text-zinc-700">
                                {tx.type === 'IN' ? '+' : '-'}
                                {Math.abs(qtyDisplay)} {line.unit || ''} {displayName}
                                {typeof line.previous_quantity === 'number' &&
                                typeof line.new_quantity === 'number' ? (
                                  <span className="text-xs text-zinc-400 ml-1">
                                    ({line.previous_quantity} → {line.new_quantity})
                                  </span>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* Low Stock & Reorder Tab */}
            {activeTab === 'reorder' && (
              <div className="space-y-6">
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                    <h3 className="font-bold text-zinc-900 text-base">
                      Threshold Low-Stock Alerts ({lowStockItems.length})
                    </h3>
                    {canWrite && (
                      <button
                        type="button"
                        onClick={() => void analyzeReorder()}
                        disabled={isAnalyzingReorder}
                        className="px-3.5 py-2 bg-purple-600 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 hover:bg-purple-700 disabled:opacity-50 transition-colors"
                      >
                        {isAnalyzingReorder ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <Sparkles size={14} />
                        )}
                        Run AI Usage Forecast
                      </button>
                    )}
                  </div>

                  {lowStockItems.length === 0 ? (
                    <div className="bg-white border border-zinc-200 rounded-2xl p-6 text-center text-sm text-zinc-500">
                      All tracked items are currently above their low-stock threshold.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {lowStockItems.map((item) => (
                        <div
                          key={item.id}
                          className="bg-red-50 border border-red-200 p-4 rounded-2xl flex flex-wrap items-center justify-between gap-3"
                        >
                          <div className="flex items-start gap-3">
                            <div className="w-9 h-9 rounded-full bg-red-100 flex items-center justify-center shrink-0">
                              <AlertTriangle className="w-5 h-5 text-red-600" />
                            </div>
                            <div>
                              <h4 className="font-bold text-red-900">{item.item_name}</h4>
                              <p className="text-red-700 text-sm">
                                Current stock: <strong>{item.quantity}</strong> {item.unit}{' '}
                                (threshold: {item.low_stock_limit} {item.unit})
                                {item.location_name ? ` • ${item.location_name}` : ''}
                              </p>
                            </div>
                          </div>
                          {canWrite && (
                            <button
                              type="button"
                              onClick={() => {
                                setCheckoutItem(item);
                                setCheckoutQty(
                                  Math.max(1, (item.low_stock_limit ?? 10) - item.quantity + 1)
                                );
                                setMovementType('IN');
                                setModalError(null);
                                setShowCheckout(true);
                              }}
                              className="px-4 py-2 bg-emerald-600 text-white rounded-lg text-xs font-bold hover:bg-emerald-700 transition-colors"
                            >
                              Restock Item
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {reorderNotice && (
                  <div
                    role="status"
                    className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-sm"
                  >
                    {reorderNotice}
                  </div>
                )}

                {reorderAlerts.length > 0 && (
                  <div className="space-y-3">
                    <h3 className="font-bold text-zinc-900 text-base flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-purple-600" />
                      AI Usage Forecast Proposals
                    </h3>
                    {reorderAlerts.map((alert, i) => (
                      <div
                        key={`${alert.item_name}-${i}`}
                        className="bg-purple-50 border border-purple-200 p-4 rounded-2xl"
                      >
                        <h4 className="font-bold text-purple-900 mb-1">
                          {alert.item_name}
                          {typeof alert.days_left === 'number'
                            ? ` (~${alert.days_left} days remaining)`
                            : ''}
                        </h4>
                        <p className="text-purple-800 text-sm leading-relaxed">{alert.message}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Pile Scan Camera Modal */}
      {isPileScanning && (
        <div className="fixed inset-0 bg-black z-50 flex flex-col">
          <div className="p-4 flex justify-between items-center bg-gradient-to-b from-black/80 to-transparent absolute top-0 left-0 right-0 z-10">
            <h3 className="text-white font-bold flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-purple-400" /> AI Pile Scan (Propose &amp; Confirm)
            </h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  openManualBatchEntry('Manual batch entry selected instead of AI camera scan.')
                }
                className="px-3 py-1.5 bg-white/20 text-white rounded-lg text-xs font-bold hover:bg-white/30 backdrop-blur-md"
              >
                Enter Manually
              </button>
              <button
                type="button"
                aria-label="Close pile scan"
                onClick={closePileScan}
                className="w-10 h-10 bg-white/20 rounded-full flex items-center justify-center text-white backdrop-blur-md"
              >
                <X size={20} />
              </button>
            </div>
          </div>
          <video ref={videoRef} autoPlay playsInline className="flex-1 object-cover w-full h-full" />
          <div className="absolute bottom-8 left-0 right-0 flex justify-center pb-safe">
            <button
              type="button"
              aria-label="Capture pile photo"
              onClick={() => void capturePileScan()}
              disabled={isProcessingVision}
              className="w-20 h-20 rounded-full border-4 border-white flex items-center justify-center p-1 disabled:opacity-50"
            >
              <div
                className={`w-full h-full bg-white rounded-full ${
                  isProcessingVision ? 'animate-pulse' : ''
                }`}
              />
            </button>
          </div>
          {isProcessingVision && (
            <div className="absolute inset-0 bg-black/60 backdrop-blur-sm flex flex-col items-center justify-center text-white">
              <Loader2 className="w-12 h-12 animate-spin mb-4 text-purple-400" />
              <p className="font-bold text-lg">Analyzing photo into a reviewable proposal...</p>
            </div>
          )}
        </div>
      )}

      {/* QR Scanner Modal */}
      {isScanningQR && (
        <div className="fixed inset-0 bg-black z-50 flex flex-col">
          <div className="p-4 flex justify-between items-center bg-gradient-to-b from-black/80 to-transparent absolute top-0 left-0 right-0 z-10">
            <h3 className="text-white font-bold">Scan QR Code</h3>
            <button
              type="button"
              aria-label="Close QR scanner"
              onClick={closeQRScan}
              className="w-10 h-10 bg-white/20 rounded-full flex items-center justify-center text-white backdrop-blur-md"
            >
              <X size={20} />
            </button>
          </div>
          <div id="qr-reader" className="flex-1 w-full bg-black flex items-center justify-center" />
        </div>
      )}

      {/* Controlled Proposal Review / Manual Batch Entry Modal (DEC-08) */}
      {batchReview && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-xl max-w-lg w-full p-6 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3 mb-4">
              <div>
                <h3 className="text-2xl font-bold text-zinc-900">
                  {batchReview.mode === 'vision_proposal'
                    ? 'Review AI Scan Proposal'
                    : 'Manual Batch Stock Entry'}
                </h3>
                <p className="text-xs text-zinc-500 mt-1">
                  Verify items and quantities below before committing stock changes.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close batch modal"
                onClick={() => {
                  setBatchReview(null);
                  setModalError(null);
                }}
                className="w-8 h-8 bg-zinc-100 rounded-full flex items-center justify-center text-zinc-500 hover:bg-zinc-200"
              >
                <X size={16} />
              </button>
            </div>

            {batchReview.notice && (
              <div
                role="alert"
                className="mb-4 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-sm"
              >
                {batchReview.notice}
              </div>
            )}

            {modalError && (
              <div
                role="alert"
                className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-sm"
              >
                {modalError}
              </div>
            )}

            <div className="space-y-3 mb-5">
              <div className="flex items-center justify-between">
                <h4 className="font-bold text-zinc-500 text-xs uppercase tracking-wider">
                  Items To Commit
                </h4>
                <button
                  type="button"
                  onClick={addManualProposalRow}
                  className="text-xs font-bold text-blue-600 hover:text-blue-700 flex items-center gap-1"
                >
                  <Plus size={14} /> Add Row
                </button>
              </div>

              {batchReview.rows.length === 0 ? (
                <div className="p-4 rounded-xl border border-dashed border-zinc-200 text-center text-sm text-zinc-500">
                  No items selected yet. Click &quot;Add Row&quot; to choose items manually.
                </div>
              ) : (
                batchReview.rows.map((row) => (
                  <div
                    key={row.rowKey}
                    className="flex flex-wrap items-center justify-between gap-2 p-3 bg-zinc-50 rounded-xl border border-zinc-200"
                  >
                    <div className="flex items-center gap-2 flex-1 min-w-[180px]">
                      <input
                        type="checkbox"
                        checked={row.included}
                        aria-label={`Include ${row.itemName || 'item'}`}
                        onChange={(e) =>
                          updateProposalRow(row.rowKey, { included: e.target.checked })
                        }
                      />
                      <select
                        aria-label="Select inventory item"
                        value={row.itemId}
                        onChange={(e) => {
                          const picked = items.find((i) => i.id === e.target.value);
                          updateProposalRow(row.rowKey, {
                            itemId: e.target.value,
                            itemName: picked?.item_name ?? row.itemName,
                            matched: Boolean(picked),
                            currentQuantity: picked?.quantity ?? null,
                            unit: picked?.unit ?? 'pcs',
                            included: Boolean(picked),
                          });
                        }}
                        className="flex-1 bg-white border border-zinc-200 rounded-lg px-2.5 py-1.5 text-sm font-semibold text-zinc-900"
                      >
                        <option value="">
                          {row.itemName ? `Unmatched: ${row.itemName}` : 'Select item...'}
                        </option>
                        {items.map((inv) => (
                          <option key={inv.id} value={inv.id}>
                            {inv.item_name} ({inv.quantity} {inv.unit})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex items-center gap-2">
                      <label className="text-xs text-zinc-500">Qty</label>
                      <input
                        type="number"
                        min={1}
                        aria-label={`Quantity for ${row.itemName || 'item'}`}
                        className="w-16 text-center bg-white border border-zinc-200 rounded-lg py-1 font-bold text-sm"
                        value={row.qty}
                        onChange={(e) =>
                          updateProposalRow(row.rowKey, {
                            qty: Math.max(1, parseInt(e.target.value, 10) || 1),
                          })
                        }
                      />
                      <button
                        type="button"
                        aria-label="Remove row"
                        onClick={() => removeProposalRow(row.rowKey)}
                        className="p-1.5 text-zinc-400 hover:text-red-600"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>
                ))
              )}

              {batchReview.unknown.length > 0 && (
                <div className="pt-2 space-y-2">
                  <h4 className="font-bold text-amber-600 text-xs uppercase tracking-wider">
                    Unrecognized Items
                  </h4>
                  {batchReview.unknown.map((item, i) => (
                    <div
                      key={`${item.description}-${i}`}
                      className="p-3 bg-amber-50 rounded-xl border border-amber-200 text-amber-900 text-sm flex items-center justify-between gap-2"
                    >
                      <span>{item.description}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setBatchReview(null);
                          openAddInventoryModal(item.description);
                        }}
                        className="px-2.5 py-1 bg-amber-200 text-amber-900 rounded-lg text-xs font-bold hover:bg-amber-300"
                      >
                        Create Item
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-4 border-t border-zinc-100 pt-5">
              <div className="flex gap-2 p-1 bg-zinc-100 rounded-xl">
                {(['OUT', 'IN'] as const).map((dir) => (
                  <button
                    key={dir}
                    type="button"
                    onClick={() =>
                      setBatchReview((prev) => (prev ? { ...prev, movementType: dir } : prev))
                    }
                    className={`flex-1 py-2 text-xs font-bold rounded-lg transition-colors ${
                      batchReview.movementType === dir
                        ? 'bg-white shadow-sm text-zinc-900'
                        : 'text-zinc-500'
                    }`}
                  >
                    {dir === 'OUT' ? 'Check Out (Deduct)' : 'Check In (Restock)'}
                  </button>
                ))}
              </div>

              {batchReview.movementType === 'OUT' && (
                <div className="flex gap-2 p-1 bg-zinc-100 rounded-xl">
                  <button
                    type="button"
                    onClick={() => setCheckoutType('Facility')}
                    className={`flex-1 py-2 text-sm font-bold rounded-lg transition-colors ${
                      checkoutType === 'Facility'
                        ? 'bg-white shadow-sm text-zinc-900'
                        : 'text-zinc-500'
                    }`}
                  >
                    Facility Use
                  </button>
                  <button
                    type="button"
                    onClick={() => setCheckoutType('Resident')}
                    className={`flex-1 py-2 text-sm font-bold rounded-lg transition-colors ${
                      checkoutType === 'Resident'
                        ? 'bg-white shadow-sm text-zinc-900'
                        : 'text-zinc-500'
                    }`}
                  >
                    Resident
                  </button>
                </div>
              )}

              {batchReview.movementType === 'OUT' && checkoutType === 'Resident' ? (
                <select
                  aria-label="Select Resident"
                  className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-4 py-3 font-medium"
                  value={selectedClient}
                  onChange={(e) => setSelectedClient(e.target.value)}
                >
                  <option value="">Select Resident...</option>
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.firstName} {c.lastName}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  placeholder={
                    batchReview.movementType === 'IN'
                      ? 'Note / donor / delivery reference (optional)'
                      : 'Describe facility use (e.g., Restocking shelter floor)'
                  }
                  className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-4 py-3 font-medium"
                  value={useCase}
                  onChange={(e) => setUseCase(e.target.value)}
                />
              )}

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setBatchReview(null);
                    setModalError(null);
                  }}
                  className="flex-1 py-3 bg-zinc-100 text-zinc-700 rounded-xl font-bold hover:bg-zinc-200 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    const selected = batchReview.rows
                      .filter((r) => r.included && r.itemId)
                      .map((r) => ({ id: r.itemId, qty: r.qty }));
                    void submitTransaction(selected, batchReview.movementType);
                  }}
                  className="flex-1 py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 disabled:opacity-50 transition-colors"
                >
                  {isSubmitting ? 'Saving...' : 'Confirm & Commit'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Single Item Atomic Stock Movement Modal */}
      {showCheckout && checkoutItem && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-xl max-w-sm w-full p-6">
            <div className="flex justify-between items-start mb-4">
              <div>
                <h3 className="text-2xl font-bold text-zinc-900">{checkoutItem.item_name}</h3>
                <p className="text-sm text-zinc-500">
                  Current Stock: {checkoutItem.quantity} {checkoutItem.unit}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close stock movement modal"
                onClick={() => {
                  setShowCheckout(false);
                  setModalError(null);
                }}
                className="w-8 h-8 bg-zinc-100 rounded-full flex items-center justify-center text-zinc-500 hover:bg-zinc-200"
              >
                <X size={16} />
              </button>
            </div>

            {modalError && (
              <div
                role="alert"
                className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-sm"
              >
                {modalError}
              </div>
            )}

            <div className="flex gap-2 p-1 bg-zinc-100 rounded-xl mb-5">
              <button
                type="button"
                onClick={() => setMovementType('OUT')}
                className={`flex-1 py-2 text-xs font-bold rounded-lg transition-colors ${
                  movementType === 'OUT'
                    ? 'bg-white shadow-sm text-zinc-900'
                    : 'text-zinc-500'
                }`}
              >
                Check Out (-)
              </button>
              <button
                type="button"
                onClick={() => setMovementType('IN')}
                className={`flex-1 py-2 text-xs font-bold rounded-lg transition-colors ${
                  movementType === 'IN'
                    ? 'bg-white shadow-sm text-emerald-700'
                    : 'text-zinc-500'
                }`}
              >
                Restock (+)
              </button>
            </div>

            <div className="flex items-center justify-center gap-4 mb-6">
              <button
                type="button"
                aria-label="Decrease quantity"
                onClick={() => setCheckoutQty((q) => Math.max(1, q - 1))}
                className="w-11 h-11 rounded-full bg-zinc-100 flex items-center justify-center text-zinc-700 hover:bg-zinc-200 transition-colors"
              >
                <Minus size={18} />
              </button>
              <input
                type="number"
                min={1}
                aria-label="Adjustment quantity"
                value={checkoutQty}
                onChange={(e) => setCheckoutQty(Math.max(1, parseInt(e.target.value, 10) || 1))}
                className="text-3xl font-black text-zinc-900 w-20 text-center bg-zinc-50 border border-zinc-200 rounded-xl py-1"
              />
              <button
                type="button"
                aria-label="Increase quantity"
                onClick={() => setCheckoutQty((q) => q + 1)}
                className="w-11 h-11 rounded-full bg-zinc-100 flex items-center justify-center text-zinc-700 hover:bg-zinc-200 transition-colors"
              >
                <Plus size={18} />
              </button>
            </div>

            <div className="space-y-4">
              {movementType === 'OUT' && (
                <div className="flex gap-2 p-1 bg-zinc-100 rounded-xl">
                  <button
                    type="button"
                    onClick={() => setCheckoutType('Facility')}
                    className={`flex-1 py-2 text-sm font-bold rounded-lg transition-colors ${
                      checkoutType === 'Facility'
                        ? 'bg-white shadow-sm text-zinc-900'
                        : 'text-zinc-500'
                    }`}
                  >
                    Facility Use
                  </button>
                  <button
                    type="button"
                    onClick={() => setCheckoutType('Resident')}
                    className={`flex-1 py-2 text-sm font-bold rounded-lg transition-colors ${
                      checkoutType === 'Resident'
                        ? 'bg-white shadow-sm text-zinc-900'
                        : 'text-zinc-500'
                    }`}
                  >
                    Resident
                  </button>
                </div>
              )}

              {movementType === 'OUT' && checkoutType === 'Resident' ? (
                <select
                  aria-label="Select Resident"
                  className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-4 py-3 font-medium"
                  value={selectedClient}
                  onChange={(e) => setSelectedClient(e.target.value)}
                >
                  <option value="">Select Resident...</option>
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.firstName} {c.lastName}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  placeholder={
                    movementType === 'IN'
                      ? 'Restock note / supplier (optional)'
                      : 'Describe facility use'
                  }
                  className="w-full bg-zinc-50 border border-zinc-200 rounded-xl px-4 py-3 font-medium"
                  value={useCase}
                  onChange={(e) => setUseCase(e.target.value)}
                />
              )}

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() =>
                  void submitTransaction([{ id: checkoutItem.id, qty: checkoutQty }], movementType)
                }
                className="w-full py-4 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 disabled:opacity-50 transition-colors mt-2"
              >
                {isSubmitting
                  ? 'Recording...'
                  : movementType === 'IN'
                    ? 'Confirm Restock'
                    : 'Confirm Checkout'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Inventory Modal */}
      {showAddInventory && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <motion.div
            initial={{ scale: 0.95, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            className="bg-white rounded-3xl shadow-xl max-w-md w-full p-8 max-h-[90vh] overflow-y-auto"
          >
            <h2 className="text-2xl font-bold mb-4">Add Inventory Item</h2>
            {modalError && (
              <div
                role="alert"
                className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-sm"
              >
                {modalError}
              </div>
            )}
            <form onSubmit={(e) => void handleAddInventory(e)} className="space-y-4">
              {facilities.length > 0 && (
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                    Facility
                  </label>
                  <select
                    required
                    className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                    value={newInventory.location_id}
                    onChange={(e) =>
                      setNewInventory({ ...newInventory, location_id: e.target.value })
                    }
                  >
                    <option value="">Select facility...</option>
                    {facilities.map((facility) => (
                      <option key={facility.id} value={facility.id}>
                        {facility.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                  Item Name
                </label>
                <input
                  type="text"
                  required
                  className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                  value={newInventory.item_name}
                  onChange={(e) =>
                    setNewInventory({ ...newInventory, item_name: e.target.value })
                  }
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                    Quantity
                  </label>
                  <input
                    type="number"
                    min={0}
                    required
                    className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                    value={newInventory.quantity}
                    onChange={(e) =>
                      setNewInventory({
                        ...newInventory,
                        quantity: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                    Unit
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. pcs, boxes"
                    className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                    value={newInventory.unit}
                    onChange={(e) => setNewInventory({ ...newInventory, unit: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                    Low Stock Limit
                  </label>
                  <input
                    type="number"
                    min={0}
                    required
                    className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                    value={newInventory.low_stock_limit}
                    onChange={(e) =>
                      setNewInventory({
                        ...newInventory,
                        low_stock_limit: Math.max(0, parseInt(e.target.value, 10) || 0),
                      })
                    }
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                    QR Data (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="QR Code string"
                    className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                    value={newInventory.qr_data}
                    onChange={(e) =>
                      setNewInventory({ ...newInventory, qr_data: e.target.value })
                    }
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                  Category
                </label>
                <select
                  className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                  value={newInventory.category}
                  onChange={(e) =>
                    setNewInventory({ ...newInventory, category: e.target.value })
                  }
                >
                  <option value="Facility">Facility</option>
                  <option value="Donation">Donation</option>
                  <option value="Food">Food</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                  Brought By (Optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. Donor Name"
                  className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                  value={newInventory.brought_by}
                  onChange={(e) =>
                    setNewInventory({ ...newInventory, brought_by: e.target.value })
                  }
                />
              </div>
              <div className="flex gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setShowAddInventory(false);
                    setModalError(null);
                  }}
                  className="flex-1 py-3 bg-zinc-100 hover:bg-zinc-200 text-zinc-600 rounded-xl font-bold transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl font-bold transition-colors"
                >
                  {isSubmitting ? 'Adding...' : 'Add Item'}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {/* Edit Item Metadata Modal (Non-Quantity Fields Only) */}
      {editingItem && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-xl max-w-md w-full p-8 max-h-[90vh] overflow-y-auto">
            <h2 className="text-2xl font-bold mb-1">Edit Item Details</h2>
            <p className="text-xs text-zinc-500 mb-5">
              Current stock ({editingItem.quantity} {editingItem.unit}) is updated via Check
              In/Out movements to preserve the audit trail.
            </p>
            {modalError && (
              <div
                role="alert"
                className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-sm"
              >
                {modalError}
              </div>
            )}
            <form onSubmit={(e) => void handleUpdateItemMetadata(e)} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                  Item Name
                </label>
                <input
                  type="text"
                  required
                  className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                  value={editForm.item_name}
                  onChange={(e) => setEditForm({ ...editForm, item_name: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                    Unit
                  </label>
                  <input
                    type="text"
                    required
                    className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                    value={editForm.unit}
                    onChange={(e) => setEditForm({ ...editForm, unit: e.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                    Low Stock Limit
                  </label>
                  <input
                    type="number"
                    min={0}
                    required
                    className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                    value={editForm.low_stock_limit}
                    onChange={(e) =>
                      setEditForm({
                        ...editForm,
                        low_stock_limit: Math.max(0, parseInt(e.target.value, 10) || 0),
                      })
                    }
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                  Category
                </label>
                <select
                  className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                  value={editForm.category}
                  onChange={(e) => setEditForm({ ...editForm, category: e.target.value })}
                >
                  <option value="Facility">Facility</option>
                  <option value="Donation">Donation</option>
                  <option value="Food">Food</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">
                  QR Data (Optional)
                </label>
                <input
                  type="text"
                  className="w-full bg-zinc-100 border-none rounded-xl px-4 py-3"
                  value={editForm.qr_data}
                  onChange={(e) => setEditForm({ ...editForm, qr_data: e.target.value })}
                />
              </div>
              <div className="flex gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setEditingItem(null);
                    setModalError(null);
                  }}
                  className="flex-1 py-3 bg-zinc-100 hover:bg-zinc-200 text-zinc-600 rounded-xl font-bold transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl font-bold transition-colors"
                >
                  {isSubmitting ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
