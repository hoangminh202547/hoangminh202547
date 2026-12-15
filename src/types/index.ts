export type AppTab =
  | 'overview'
  | 'schedule'
  | 'attendance'
  | 'staff'
  | 'feedback'
  | 'warehouse'
  | 'scanner'
  | 'expiry'
  | 'returns'
  | 'promotions'
  | 'promoProposals'
  | 'supabase'
  | 'monitoring'
  | 'storage'
  | 'settings'
  | 'access'
  | 'activity';

export type NavGroupId = 'ops' | 'goods' | 'system';

export type UserRole = 'store_manager' | 'supervisor' | 'shift_lead' | 'staff';

export type ShiftType = 'morning' | 'afternoon' | 'evening' | 'full_day' | 'custom';

export type ScheduleStatus = 'registered' | 'confirmed' | 'completed' | 'cancelled';

export type SyncState =
  | 'connecting'
  | 'connected'
  | 'syncing'
  | 'synced'
  | 'disconnected'
  | 'error';

export type DataBackendMode = 'supabase' | 'firebase';

export interface SupabaseConfig {
  url: string;
  anonKey: string;
}

export type SupabaseConfigSource =
  | 'env_build'
  | 'env_runtime'
  | 'firestore_user'
  | 'manual'
  | 'none';

export type SupabaseRuntimeEnv =
  | 'vercel_production'
  | 'vercel_preview'
  | 'ai_studio'
  | 'local';

export type SupabaseKeyType = 'publishable' | 'anon_jwt' | 'invalid';

export type SupabaseOverallStatus =
  | 'not_configured'
  | 'invalid_config'
  | 'configured_untested'
  | 'checking'
  | 'connected_full'
  | 'connected_db_rls'
  | 'auth_error'
  | 'permission_rls_error'
  | 'schema_error'
  | 'realtime_error'
  | 'network_error';

export type SupabaseSubsystemStatus =
  | 'idle'
  | 'ok'
  | 'warning'
  | 'error'
  | 'rls_protected';

export interface ModuleAccessFlags {
  overview: boolean;
  schedule: boolean;
  attendance: boolean;
  staff: boolean;
  feedback: boolean;
  warehouse: boolean;
  scanner: boolean;
  expiry: boolean;
  returns: boolean;
  promotions: boolean;
  promoProposals: boolean;
  supabase: boolean;
  monitoring: boolean;
  storage: boolean;
  settings: boolean;
  access: boolean;
  activity: boolean;
}

export type SchedulePermissionLevel = 'view' | 'edit' | 'manage' | 'admin';

export type ScheduleShiftCode =
  | 'ca_sang'
  | 'hanh_chinh'
  | 'ca_chieu'
  | 'parttime_1700'
  | 'parttime_1730'
  | 'parttime_1800'
  | 'do'
  | 'al'
  | 'ph'
  | 'nb';

export type ShiftRegistrationStatus = 'pending' | 'approved' | 'rejected';

export type ScheduleMatrixSortMode =
  | 'custom'
  | 'name_asc'
  | 'name_desc'
  | 'position_asc'
  | 'shifts_desc';

export interface ShiftRegistration {
  id: string;
  staffUid: string;
  staffName: string;
  department: string;
  date: string; // YYYY-MM-DD
  shiftType: ScheduleShiftCode;
  note: string;
  status: ShiftRegistrationStatus;
  memberUids: string[];
  createdBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface OfficialWorkSchedule {
  id: string;
  staffUid: string;
  staffName: string;
  department: string;
  date: string; // YYYY-MM-DD
  shiftType: ScheduleShiftCode;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  isPublished: boolean;
  sourceRegId: string | null;
  note: string;
  isTrucDam: boolean;
  memberUids: string[];
  createdBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ScheduleMatrixConfig {
  sortMode: ScheduleMatrixSortMode;
  customOrder: string[];
  hiddenUids: string[];
  memberUids: string[];
  updatedBy: string;
  updatedByName: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ScheduleStaffMember {
  uid: string;
  name: string;
  department: string;
  email?: string;
}

export type ScheduleWheelShiftCode =
  | 'ca_sang'
  | 'hanh_chinh'
  | 'ca_chieu'
  | 'do'
  | 'may_man';

export interface ScheduleWheelSlotConfig {
  enabled: boolean;
  total: number;
  remaining: number;
}

export interface ScheduleWheelSettings {
  enabled: boolean;
  activeDate: string; // YYYY-MM-DD
  modeLabel: string;
  memberUids: string[];
  updatedBy: string;
  updatedByName: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ScheduleWheelPool {
  date: string; // YYYY-MM-DD
  modeLabel: string;
  isActiveForSpin: boolean;
  slots: Record<ScheduleWheelShiftCode, ScheduleWheelSlotConfig>;
  spunUids: string[];
  memberUids: string[];
  updatedBy: string;
  updatedByName: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ScheduleWheelSpin {
  id: string;
  date: string; // YYYY-MM-DD
  staffUid: string;
  staffName: string;
  department: string;
  shiftType: ScheduleWheelShiftCode;
  scheduleId: string;
  createdBy: string;
  createdAt: string | null;
}

export interface ModulePermissions {
  scopeAll: boolean;
  barcodeView: boolean;
  barcodeCreate: boolean;
  barcodeEdit: boolean;
  barcodeDelete: boolean;
  scheduleView: boolean;
  scheduleCreate: boolean;
  scheduleEdit: boolean;
  scheduleDelete: boolean;
  scheduleApprove: boolean;
  scheduleLevel?: SchedulePermissionLevel;
  allowExport: boolean;
  activityView: boolean;
  allowSupabase: boolean;
  modulePerms?: Partial<ModuleAccessFlags>;
}

export interface AuthorizedEmail extends ModulePermissions {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  active: boolean;
  note: string;
  grantedBy: string;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface EffectivePermissions extends ModulePermissions {
  authorized: boolean;
  isSuperAdmin: boolean;
  role: UserRole;
  modules: ModuleAccessFlags;
}

export interface AuthenticatedUser {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  provider: 'supabase' | 'firebase';
}

export interface UserProfileRecord {
  id: string;
  email: string;
  displayName: string;
  position: string;
  avatarUrl: string;
  avatarPath: string;
  birthDate: string;
  gender: string;
  phone: string;
  updatedAt: string | null;
}

export interface LeaveRulesConfig {
  maxDoPerWeek: number;
  weekdayMaxDo: number;
  weekendMaxDo: number;
  requireAdminOverride: boolean;
}

export interface ShiftDefinition {
  id: string;
  code: string;
  name: string;
  startTime: string;
  endTime: string;
  isDayOff: boolean;
  sortOrder: number;
  active: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface BarcodeScan {
  id: string;
  ownerId: string;
  ownerEmail: string;
  code: string;
  format: string;
  sessionName: string;
  quantity: number;
  note: string;
  version: number;
  updatedBy: string;
  syncedToSupabase: boolean;
  scannedAt: string | null;
  updatedAt: string | null;
}

export interface WorkSchedule {
  id: string;
  ownerId: string;
  ownerEmail: string;
  employeeName: string;
  title: string;
  workDate: string; // YYYY-MM-DD
  shiftType: ShiftType;
  shiftId?: string | null;
  isDayOff?: boolean;
  overrideApproved?: boolean;
  overrideReason?: string;
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  location: string;
  status: ScheduleStatus;
  note: string;
  approvedBy: string;
  approvedAt: string | null;
  version: number;
  updatedBy: string;
  syncedToSupabase: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AttendanceNoteEntry {
  id: string;
  type: 'overtime' | 'early_leave' | 'clear_time' | 'incident' | 'note';
  content: string;
  createdAt: string;
  createdBy: string;
}

export interface AttendanceRecord {
  id: string;
  scheduleId: string | null;
  ownerId: string;
  ownerEmail: string;
  employeeName: string;
  shiftName: string;
  workDate: string;
  checkInAt: string;
  checkOutAt: string | null;
  isUnscheduled: boolean;
  status: 'checked_in' | 'checked_out' | 'early_leave' | 'overtime' | 'clear_time';
  notesHistory: AttendanceNoteEntry[];
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CustomerFeedback {
  id: string;
  ownerId: string;
  ownerEmail: string;
  employeeName: string;
  feedbackDate: string;
  category: 'product' | 'service';
  productName: string;
  content: string;
  imagePath: string;
  imageThumbPath: string;
  createdAt: string;
}

export interface ProductCatalogItem {
  id: string;
  productCode: string;
  barcode: string;
  name: string;
  unit: string;
  price: number;
  supplierName: string;
  updatedBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SupplierPolicyItem {
  id: string;
  category: string;
  supplierName: string;
  supplierSystemName: string;
  productName: string;
  returnPolicy: string;
  warnMonthsBefore: number;
  updatedBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ExpiryTrackingItem {
  id: string;
  productCode: string;
  barcode: string;
  productName: string;
  unit: string;
  quantity: number;
  itemStatus: 'active' | 'out_of_stock';
  supplierSystemName: string;
  returnPolicy: string;
  warnMonthsBefore: number;
  mfgDate: string;
  expDate: string;
  ptCode: string;
  note: string;
  updatedBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ReturnRecordItem {
  id: string;
  ptCode: string;
  supplierSystemName: string;
  productSummary: string;
  returnMethod: string;
  returnPolicy?: string;
  progress: 'processing' | 'completed';
  reportedDate: string;
  completedDate: string;
  lastUpdateNote: string;
  updatedBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ReturnWithdrawalAlertItem {
  id: string;
  recordId: string;
  ptCode: string;
  supplierSystemName: string;
  itemSummary: string;
  fullProductSummary: string;
  expDate: string;
  returnMethod: string;
  reportedDate: string;
  progress: 'processing' | 'completed';
}

export interface PromotionItem {
  id: string;
  productCode: string;
  barcode: string;
  productName: string;
  hasBBadge: boolean;
  unit: string;
  expDate: string;
  quantity: number;
  discountRate: number;
  regularPrice: number;
  promoPrice: number;
  ptCode: string;
  status: 'active' | 'scheduled' | 'ended';
  updatedBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export type PromoProposalStatus = 'pending' | 'approved' | 'rejected';

export interface PromoProposalItem {
  id: string;
  proposalDate: string; // YYYY-MM-DD
  staffUid: string;
  staffEmail: string;
  staffShortName: string;
  productCode: string;
  barcode: string;
  productName: string;
  isParallelPromo: boolean;
  unit: string;
  quantity: number;
  expDate: string; // YYYY-MM-DD
  oldDiscountRate: number;
  isOldBuyOneGetOne: boolean;
  newDiscountRate: number;
  isBuyOneGetOne: boolean;
  regularPrice: number;
  promoPrice: number;
  totalRegularPrice: number;
  totalPromoPrice: number;
  reason: string;
  status: PromoProposalStatus;
  sourceExpiryId: string | null;
  approvedBy: string;
  approvedAt: string | null;
  rejectionReason: string;
  memberUids: string[];
  createdBy: string;
  updatedBy: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface StorageFileEntry {
  id: string;
  bucket: string;
  name: string;
  path: string;
  sizeBytes: number;
  mimeType: string;
  createdAt: string | null;
  updatedAt: string | null;
  ownerFolder: string;
  category: 'image' | 'pdf' | 'excel' | 'other';
}

export type ActivityModule =
  | 'barcode'
  | 'schedule'
  | 'attendance'
  | 'staff'
  | 'feedback'
  | 'warehouse'
  | 'expiry'
  | 'returns'
  | 'promotions'
  | 'promoProposals'
  | 'storage'
  | 'access'
  | 'system'
  | 'export';

export type ActivityAction =
  | 'create'
  | 'update'
  | 'delete'
  | 'approve'
  | 'cancel'
  | 'export'
  | 'sync'
  | 'migrate';

export interface ActivityLog {
  id: string;
  actorId: string;
  actorEmail: string;
  actorName: string;
  actorRole: UserRole;
  module: ActivityModule;
  action: ActivityAction;
  targetId: string;
  summary: string;
  changes: Record<string, unknown>;
  createdAt: string;
}

export interface EditConflict {
  entity: 'barcode_scans' | 'work_schedules' | 'user_access';
  recordId: string;
  title: string;
  expectedVersion: number;
  serverVersion: number;
  serverUpdatedBy: string;
  serverUpdatedAt: string | null;
  localSummary: string;
  serverSummary: string;
  onReloadLatest: () => void;
  onForceOverwrite: () => Promise<void>;
}

export interface ToastMessage {
  id: string;
  type: 'success' | 'error' | 'info';
  message: string;
}

export interface UiPreferences {
  defaultPageSize: 20 | 50 | 100;
  compactSidebar: boolean;
  autoCollapseSidebar?: boolean;
  autoResetPromoIdle: boolean;
}
