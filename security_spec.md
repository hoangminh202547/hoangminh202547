# Security Specification — Vận Hành TPCN (RBAC & Work Schedule)

## 1. Data Invariants
1. **Bootstrapped Super Admin & Authorized Email Allowlist**: Only `hoangminh202547@gmail.com` (verified) and active verified emails listed in `authorized_emails/{emailKey}` can access application collections.
2. **Prevent Self-Assigned Privileges**: Only verified Admins (`isAdmin()`) can create, update, list, or delete entries in `authorized_emails`. Users can only read (`get`) their own `authorized_emails/{authEmailKey()}` record.
3. **Immutable Super Admin Protection**: `hoangminh202547@gmail.com` cannot be deactivated or deleted via `authorized_emails` mutations.
4. **Work Schedule 4-Tier RBAC (`view` / `edit` / `manage` / `admin`)**:
   - `view`: Can register own shifts (`shiftRegistrations` with `status == 'pending'`, `staffUid == request.auth.uid`, `createdBy == request.auth.uid`), read/list own registrations plus `shiftType == 'do'` registrations for real-time DO quota locking, delete own `pending` registrations, read published `workSchedules` (`isPublished == true`), and read `scheduleConfigs/weekly_matrix`.
   - `edit`: All `view` rights + create/update `workSchedules` and create/update `scheduleConfigs/weekly_matrix`. Cannot approve/reject/delete registrations or delete `workSchedules`.
   - `manage`: All `edit` rights + list/read all `shiftRegistrations`, approve/reject/delete `shiftRegistrations`, and delete `workSchedules`.
   - `admin`: Full rights including `authorized_emails` management and terminal state overrides.
5. **Promotion Proposals (`promoProposals`)**: Active authorized non-viewer users (`isAuthorizedUser() && !isViewer()`) can list/read store proposals, submit proposals (`status == 'pending'`, `createdBy == request.auth.uid`, `createdAt == request.time`, optional `sourceExpiryId`, `rejectionReason == ''`, optional `isOldBuyOneGetOne` / `isBuyOneGetOne` booleans), and edit `pending` proposals (`existing().status == 'pending' && incoming().status == 'pending'`) without setting `status` to `approved` or `rejected` (`approved` and `rejected` proposals are strictly read-only for `staff`). Regular `staff` can only delete their own `pending` proposals. When `isBuyOneGetOne` is enabled (`true`), `promoPrice` must equal `regularPrice`. Only `isManagerOrAdmin()` (`shift_lead`, `supervisor`, `store_manager`) can approve/reject proposals (`status -> 'approved' | 'rejected'`, setting `approvedBy`, `approvedAt == request.time`, and requiring non-empty `rejectionReason` up to 500 chars when `status == 'rejected'`), edit non-pending proposals, or delete any proposal.
6. **Lucky Wheel (`luckyWheelTopics` & `luckyWheelResults`)**: Managers (`isManagerOrAdmin()`) can create, edit, and delete Lucky Wheel topics (`title`, `prizes`, quantities). All active non-viewer users (`isAuthorizedUser() && !isViewer()`) can read topics/results and spin active topics via an atomic 2-document transaction that decrements exactly one prize's `remaining` by 1 in `prizeMap`, increments `totalSpins`, and writes an immutable `luckyWheelResults/{resultId}` record (`spunAt == request.time`, `spinnerUid == request.auth.uid`). **Only `supervisor` / `store_manager` (`isSupervisorOrAdmin()`) can delete `luckyWheelResults`** (`shift_lead` and `staff` are strictly denied).
7. **Strict Schema, Array Bounds & Temporal Integrity**: All writes validate `hasAll` + `hasOnly` keys, string/array `.size()` bounds (`note <= 300`, `memberUids.size() <= 200`), `isValidId()`, `affectedKeys().hasOnly(...)`, terminal status locking, and `request.time` timestamps.

## 2. Dirty Dozen Attack Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read/list on `/barcode_scans`, `/shiftRegistrations`, `/workSchedules`, `/promoProposals`, `/luckyWheelTopics`, `/luckyWheelResults`, or `/authorized_emails`
2. Verified non-authorized Gmail (`stranger@gmail.com`) listing `/shiftRegistrations`, `/workSchedules`, `/promoProposals`, or `/luckyWheelResults`
3. Non-admin `staff` creating `/authorized_emails` with `role: 'admin'`
4. Deactivated user (`active: false`) creating a `/shiftRegistrations`, `/promoProposals`, or `/luckyWheelResults` document
5. `view` role attempting to create or update `/workSchedules` or `/scheduleConfigs/weekly_matrix`
6. `view` or `edit` role attempting to approve (`/shiftRegistrations` status -> `approved`) or delete another user's `/shiftRegistrations`
7. `view` user trying to delete an already `approved` or `rejected` own `/shiftRegistrations`
8. Spoofed `staffUid`, `spinnerUid`, or `createdBy` when creating `/shiftRegistrations`, `/promoProposals`, or `/luckyWheelResults`
9. Oversized `note` (> 300 chars) or shadow field (`isAdmin: true`) on `/shiftRegistrations`, `/workSchedules`, `/promoProposals`, or `/luckyWheelTopics`
10. Unverified email user (`email_verified: false`) writing to any collection
11. `edit` user attempting to delete a `/workSchedules` document (`manage`+ required)
12. Path ID mismatch or forged client `createdAt`/`spunAt` timestamp on `/workSchedules`, `/shiftRegistrations`, `/promoProposals`, or `/luckyWheelResults`
13. Regular `staff` attempting to self-approve (`/promoProposals` status -> `'approved'`), edit an already `approved` or `rejected` `/promoProposals` doc, or delete another staff member's `/promoProposals` document
14. Non-supervisor (`staff` or `shift_lead`) attempting to delete a `/luckyWheelResults` record or tamper with prize `total` counts during a spin update

