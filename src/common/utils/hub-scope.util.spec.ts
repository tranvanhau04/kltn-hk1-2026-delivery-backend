import { ForbiddenException } from '@nestjs/common';
import { UserRole } from '../../entities/user.entity';
import {
  assertDepotAccess,
  assertOrderHubAccess,
  assertTransferHubAccess,
  resolveEffectiveDepotId,
} from './hub-scope.util';

describe('hub-scope.util (Phase 1 Hub-based Authorization)', () => {
  const admin = { role: UserRole.ADMIN, depotId: null };
  const dispatcherA = { role: UserRole.DISPATCHER, depotId: 'hub-hcm-01' };
  const dispatcherNoHub = { role: UserRole.DISPATCHER, depotId: null };

  describe('resolveEffectiveDepotId', () => {
    it('allows ADMIN to query any hub or all hubs', () => {
      expect(resolveEffectiveDepotId(admin, undefined)).toBeUndefined();
      expect(resolveEffectiveDepotId(admin, 'hub-hn-01')).toBe('hub-hn-01');
    });

    it('forces DISPATCHER to their assigned hub when client omits depotId', () => {
      expect(resolveEffectiveDepotId(dispatcherA)).toBe('hub-hcm-01');
      expect(resolveEffectiveDepotId(dispatcherA, 'hub-hcm-01')).toBe('hub-hcm-01');
    });

    it('rejects DISPATCHER requesting another hub', () => {
      expect(() => resolveEffectiveDepotId(dispatcherA, 'hub-hn-01')).toThrow(ForbiddenException);
    });

    it('rejects DISPATCHER with no assigned depotId', () => {
      expect(() => resolveEffectiveDepotId(dispatcherNoHub)).toThrow(ForbiddenException);
    });
  });

  describe('assertDepotAccess', () => {
    it('passes for ADMIN regardless of resource depot', () => {
      expect(() => assertDepotAccess(admin, 'hub-hn-01')).not.toThrow();
      expect(() => assertDepotAccess(admin, null)).not.toThrow();
    });

    it('blocks DISPATCHER accessing a resource from another hub', () => {
      expect(() => assertDepotAccess(dispatcherA, 'hub-hcm-01')).not.toThrow();
      expect(() => assertDepotAccess(dispatcherA, 'hub-hn-01')).toThrow(ForbiddenException);
      expect(() => assertDepotAccess(dispatcherA, null)).toThrow(ForbiddenException);
    });
  });

  describe('assertOrderHubAccess', () => {
    it('allows READ when any hub slot matches assigned hub', () => {
      expect(() =>
        assertOrderHubAccess(
          dispatcherA,
          { pickupDepotId: 'hub-hcm-01', currentDepotId: 'hub-hn-01', depotId: 'hub-hn-01' },
          'READ',
        ),
      ).not.toThrow();
    });

    it('blocks WRITE_PHYSICAL when physical currentDepotId is at another hub', () => {
      expect(() =>
        assertOrderHubAccess(
          dispatcherA,
          { pickupDepotId: 'hub-hcm-01', currentDepotId: 'hub-hn-01', depotId: 'hub-hn-01' },
          'WRITE_PHYSICAL',
        ),
      ).toThrow(ForbiddenException);
    });
  });

  describe('assertTransferHubAccess', () => {
    const transfer = { fromDepotId: 'hub-hcm-01', toDepotId: 'hub-hn-01' };

    it('allows origin hub to dispatch/cancel and denies destination hub', () => {
      expect(() => assertTransferHubAccess(dispatcherA, transfer, 'ORIGIN_ACTION')).not.toThrow();
      expect(() => assertTransferHubAccess(dispatcherA, transfer, 'DESTINATION_ACTION')).toThrow(
        ForbiddenException,
      );
    });

    it('allows both origin and destination hubs to VIEW', () => {
      const dispatcherB = { role: UserRole.DISPATCHER, depotId: 'hub-hn-01' };
      const dispatcherC = { role: UserRole.DISPATCHER, depotId: 'hub-dn-01' };
      expect(() => assertTransferHubAccess(dispatcherA, transfer, 'VIEW')).not.toThrow();
      expect(() => assertTransferHubAccess(dispatcherB, transfer, 'VIEW')).not.toThrow();
      expect(() => assertTransferHubAccess(dispatcherC, transfer, 'VIEW')).toThrow(
        ForbiddenException,
      );
    });
  });
});
