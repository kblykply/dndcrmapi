import { NotificationsGateway } from './notifications.gateway';

describe('Notification socket account access', () => {
  it('stops delivery to an existing socket after a role change', async () => {
    const gateway = new NotificationsGateway(
      {} as any,
      {
        user: {
          findUnique: jest.fn(async () => ({
            role: 'AGENCY_ENTRY',
            isActive: true,
          })),
        },
      } as any,
    );
    const disconnectSockets = jest.fn(),
      emit = jest.fn();
    gateway.server = {
      in: jest.fn(() => ({ disconnectSockets })),
      to: jest.fn(() => ({ emit })),
    } as any;
    await gateway.emitNotificationToUser('user', { private: 'internal data' });
    expect(disconnectSockets).toHaveBeenCalledWith(true);
    expect(emit).not.toHaveBeenCalled();
  });
  it('continues live notification delivery for active employee accounts', async () => {
    const gateway = new NotificationsGateway(
      {} as any,
      {
        user: {
          findUnique: jest.fn(async () => ({ role: 'SALES', isActive: true })),
        },
      } as any,
    );
    const emit = jest.fn();
    gateway.server = { to: jest.fn(() => ({ emit })) } as any;
    await gateway.emitUnreadCount('user', 2);
    expect(emit).toHaveBeenCalledWith('notification:unread-count', {
      unread: 2,
    });
  });
  it.each([
    { role: 'AGENCY_ENTRY', isActive: true },
    { role: 'SALES', isActive: false },
    null,
  ])('denies restricted, inactive or deleted accounts: %j', async (account) => {
    const gateway = new NotificationsGateway(
      {
        verifyAsync: jest.fn(async () => ({ sub: 'user', role: 'ADMIN' })),
      } as any,
      { user: { findUnique: jest.fn(async () => account) } } as any,
    );
    const socket = {
      handshake: { auth: { token: 'synthetic' } },
      data: {},
      disconnect: jest.fn(),
      join: jest.fn(),
    };
    await gateway.handleConnection(socket as any);
    expect(socket.disconnect).toHaveBeenCalled();
    expect(socket.join).not.toHaveBeenCalled();
  });
});
