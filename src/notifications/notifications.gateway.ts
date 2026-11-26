import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from "@nestjs/websockets";
import { JwtService } from "@nestjs/jwt";
import type { Server, Socket } from "socket.io";
import { PrismaService } from '../prisma/prisma.service';

@WebSocketGateway({
  cors: {
    origin: true,
    credentials: true,
  },
})
export class NotificationsGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  constructor(private jwtService: JwtService, private prisma: PrismaService) {}

  private getUserRoom(userId: string) {
    return `user:${userId}`;
  }

  async handleConnection(client: Socket) {
    try {
      const token =
        client.handshake.auth?.token ||
        this.extractBearer(client.handshake.headers?.authorization);

      if (!token) {
        client.disconnect();
        return;
      }

      const payload = await this.jwtService.verifyAsync(token, {
        secret:
          process.env.JWT_ACCESS_SECRET ||
          process.env.JWT_SECRET ||
          "dev-secret-change-me",
      });

      const userId = payload?.sub;
      if (!userId) {
        client.disconnect();
        return;
      }

      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, role: true } });
      if (!user?.isActive || user.role === 'AGENCY_ENTRY') { client.disconnect(); return; }

      client.data.userId = userId;
      await client.join(this.getUserRoom(userId));
    } catch {
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    const userId = client.data?.userId;
    if (userId) {
      client.leave(this.getUserRoom(userId));
    }
  }

  @SubscribeMessage("notifications:join")
  async joinOwnRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { userId?: string },
  ) {
    const socketUserId = client.data?.userId;
    if (!socketUserId) return { ok: false };

    if (body?.userId && body.userId !== socketUserId) {
      return { ok: false, message: "No access" };
    }

    await client.join(this.getUserRoom(socketUserId));
    return { ok: true };
  }

  emitNotificationToUser(userId: string, notification: any) {
    return this.emitAllowed(userId, 'notification:new', notification);
  }

  emitUnreadCount(userId: string, unread: number) {
    return this.emitAllowed(userId, 'notification:unread-count', { unread });
  }

  emitNotificationRead(userId: string, notificationId: string) {
    return this.emitAllowed(userId, 'notification:read', { id: notificationId });
  }

  emitNotificationDeleted(userId: string, notificationId: string) {
    return this.emitAllowed(userId, 'notification:deleted', { id: notificationId });
  }

  private async emitAllowed(userId: string, event: string, payload: unknown) {
    try {
      // Recheck passive sockets too: a role may have changed since connection.
      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, role: true } });
      if (!user?.isActive || user.role === 'AGENCY_ENTRY') {
        this.server?.in(this.getUserRoom(userId)).disconnectSockets(true);
        return;
      }
      this.server?.to(this.getUserRoom(userId)).emit(event, payload);
    } catch {
      // Live delivery is best effort. Persisted notifications remain available to authorized users.
    }
  }

  private extractBearer(authorization?: string | string[]) {
    if (!authorization) return null;
    const value = Array.isArray(authorization)
      ? authorization[0]
      : authorization;

    if (!value?.startsWith("Bearer ")) return null;
    return value.slice(7);
  }
}
