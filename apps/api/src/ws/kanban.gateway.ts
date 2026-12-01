import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { AuthService } from '../auth/auth.service.js';
import { ArcanaAuthService } from '../auth/arcana/arcana-auth.service.js';
import { LegacyAuthCounter } from '../auth/arcana/legacy-auth.counter.js';
import { getJwtSecret } from '../auth/jwt-secret.js';
import { maySubscribeToProject } from '../plan-graph/project-membership.js';
import { ProjectMembershipService } from '../plan-graph/project-membership.service.js';

export type KanbanEvent =
  | 'task:moved'
  | 'task:updated'
  | 'task:assigned'
  | 'task:created'
  | 'task:deleted';

/** setTimeout fires at once for a longer delay, so a distant expiry is reached in steps. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * KanbanGateway — Socket.io gateway for real-time Kanban board updates.
 * Auth: validate JWT from socket.handshake.auth.token on connect; the token's user
 * must exist (AuthService.validateJwtPayload, as in the HTTP JWT strategy). Verifier
 * choice is the same as for HTTP (ArcanaAuthService.routes). The socket is disconnected
 * when its token expires in the Auth Arcana rollout mode; the client must reconnect with a fresh token.
 * Rooms: project:{projectId} — clients subscribe per-project.
 *
 * KCLIVE-10 AC4: join:project requires current workspace membership of the
 * project's workspace. A logged-in socket alone is insufficient.
 */
@Injectable()
@WebSocketGateway({
  cors: {
    origin: process.env.WEB_URL ?? 'https://app.muneral.com',
    credentials: true,
  },
  namespace: '/kanban',
})
export class KanbanGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(KanbanGateway.name);

  @WebSocketServer()
  server: Server;

  /** Connect-time authentication still in flight, or finished, per socket. */
  private readonly authentication = new WeakMap<Socket, Promise<void>>();

  /** Pending disconnect at token expiry, per socket. */
  private readonly expiry = new WeakMap<Socket, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly jwtService: JwtService,
    private readonly projectMembership: ProjectMembershipService,
    private readonly authService: AuthService,
    @Optional() private readonly arcanaAuth?: ArcanaAuthService,
    @Optional() private readonly legacyAuthCounter?: LegacyAuthCounter,
  ) {}

  handleConnection(socket: Socket): Promise<void> {
    // Recorded synchronously: Nest binds message handlers without waiting for this hook,
    // so join:project has to be able to wait for the user lookup.
    const authentication = this.authenticate(socket);
    this.authentication.set(socket, authentication);
    return authentication;
  }

  private async authenticate(socket: Socket): Promise<void> {
    const token = socket.handshake.auth['token'] as string | undefined;
    if (!token) {
      socket.disconnect(true);
      return;
    }

    if (this.arcanaAuth?.routes(token)) {
      try {
        const { user, expiresAt } = await this.arcanaAuth.authenticate(token);
        socket.data['userId'] = user.id;
        this.disconnectAt(socket, expiresAt);
      } catch {
        socket.disconnect(true);
      }
      return;
    }

    try {
      const payload = this.jwtService.verify(token, {
        secret: getJwtSecret(),
      }) as { sub: string; type: string; exp?: number };

      if (payload.type !== 'access') {
        socket.disconnect(true);
        return;
      }

      const enforceExpiry = this.arcanaAuth?.enabled;
      const expiry = enforceExpiry ? payload.exp : undefined;
      if (enforceExpiry && !Number.isFinite(expiry)) {
        socket.disconnect(true);
        return;
      }

      const user = await this.authService.validateJwtPayload(payload);
      if (!user) {
        socket.disconnect(true);
        return;
      }

      // Attach userId to socket data for room management
      socket.data['userId'] = payload.sub;
      this.legacyAuthCounter?.record('ws');
      if (expiry !== undefined) this.disconnectAt(socket, expiry);
    } catch {
      socket.disconnect(true);
    }
  }

  /** Disconnect the socket at `expiresAt` (seconds since the epoch). */
  private disconnectAt(socket: Socket, expiresAt: number): void {
    // The client left while it was being authenticated: nothing is left to expire.
    if (socket.disconnected) return;

    const remaining = expiresAt * 1000 - Date.now();
    if (remaining <= 0) {
      delete socket.data['userId'];
      socket.disconnect(true);
      return;
    }
    const timer = setTimeout(
      () => this.disconnectAt(socket, expiresAt),
      Math.min(remaining, MAX_TIMER_DELAY_MS),
    );
    timer.unref();
    this.expiry.set(socket, timer);
  }

  handleDisconnect(socket: Socket): void {
    // Socket.io removes the socket from its rooms; only the expiry timer is ours.
    clearTimeout(this.expiry.get(socket));
    this.expiry.delete(socket);
  }

  @SubscribeMessage('join:project')
  async handleJoinProject(
    @MessageBody() data: { projectId: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ ok: boolean; reason: string }> {
    await this.authentication.get(socket);
    const userId = socket.data['userId'] as string | undefined;
    const projectId = data?.projectId;

    const membership = await this.projectMembership.lookup(userId, projectId);
    const decision = maySubscribeToProject(userId, projectId, membership);
    if (!decision.allowed) {
      this.logger.warn(
        `join:project refused user=${userId ?? 'none'} project=${projectId ?? 'none'} reason=${decision.reason}`,
      );
      return { ok: false, reason: decision.reason };
    }

    await socket.join(`project:${projectId}`);
    return { ok: true, reason: decision.reason };
  }

  @SubscribeMessage('leave:project')
  handleLeaveProject(
    @MessageBody() data: { projectId: string },
    @ConnectedSocket() socket: Socket,
  ): void {
    void socket.leave(`project:${data.projectId}`);
  }

  /**
   * Emit a Kanban event to all clients watching a project.
   * Called by KanbanService after every state-changing operation.
   */
  emit(projectId: string, event: KanbanEvent, payload: unknown): void {
    this.server.to(`project:${projectId}`).emit(event, payload);
  }
}
