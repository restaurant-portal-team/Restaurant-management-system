import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Public, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import type { StaffRole } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ImageUploadsService, type ImageView, type UploadIntent } from './image-uploads.service.js';

/** Upload intents per client (on top of the per-user limit of five unfinished uploads). Decision D7. */
export const UPLOAD_THROTTLE = { limit: 10, ttl: 60_000 } as const;
/** Same budget as the public menu read. */
export const BRANDING_THROTTLE = { limit: 60, ttl: 60_000 } as const;

const uuid = new ParseUUIDPipe({ version: undefined });

export interface MyProfile {
  id: string;
  fullName: string;
  email: string;
  role: StaffRole;
  /** Short-lived private URL (never cached by the API: Cache-Control no-store), or null for initials. */
  avatar: ImageView | null;
}

/**
 * Own profile and profile picture (decision D2): every signed-in staff member, ONLY for their own account. There is no
 * user id in these routes: the target is always the session user, so another employee's picture cannot be addressed.
 */
@Controller('me')
@Roles('OWNER', 'KITCHEN_STAFF', 'WAITER')
export class MeController {
  constructor(
    private readonly images: ImageUploadsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('profile')
  @Header('Cache-Control', 'no-store')
  async profile(@CurrentStaff() actor: AuthenticatedStaff): Promise<{ profile: MyProfile; imageUploadsEnabled: boolean }> {
    const user = await this.prisma.user.findUnique({ where: { id: actor.id }, select: { avatarKey: true } });
    return {
      profile: {
        id: actor.id,
        fullName: actor.fullName,
        email: actor.email,
        role: actor.role,
        avatar: await this.images.privateView(user?.avatarKey),
      },
      imageUploadsEnabled: this.images.enabled,
    };
  }

  @Post('avatar/uploads')
  @Throttle({ default: UPLOAD_THROTTLE })
  @Header('Cache-Control', 'no-store')
  async createUpload(@CurrentStaff() actor: AuthenticatedStaff, @Req() req: Request): Promise<UploadIntent> {
    return this.images.createIntent({ kind: 'AVATAR', targetId: actor.id }, actor, getRequestId(req));
  }

  @Post('avatar/uploads/:uploadId/confirm')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async confirm(
    @Param('uploadId', uuid) uploadId: string,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ avatar: ImageView | null }> {
    const { image } = await this.images.confirm({ kind: 'AVATAR', targetId: actor.id }, uploadId, actor, getRequestId(req));
    return { avatar: image };
  }

  @Delete('avatar')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  async remove(@CurrentStaff() actor: AuthenticatedStaff, @Req() req: Request): Promise<void> {
    await this.images.remove({ kind: 'AVATAR', targetId: actor.id }, actor, getRequestId(req));
  }
}

/** Dish images: Owner only. Published to the public bucket after verification. */
@Controller('menu-items/:id/image')
@Roles('OWNER')
export class DishImageController {
  constructor(private readonly images: ImageUploadsService) {}

  @Post('uploads')
  @Throttle({ default: UPLOAD_THROTTLE })
  @Header('Cache-Control', 'no-store')
  async createUpload(
    @Param('id', uuid) id: string,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<UploadIntent> {
    return this.images.createIntent({ kind: 'DISH', targetId: id }, actor, getRequestId(req));
  }

  @Post('uploads/:uploadId/confirm')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async confirm(
    @Param('id', uuid) id: string,
    @Param('uploadId', uuid) uploadId: string,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ image: ImageView | null }> {
    return this.images.confirm({ kind: 'DISH', targetId: id }, uploadId, actor, getRequestId(req));
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  async remove(@Param('id', uuid) id: string, @CurrentStaff() actor: AuthenticatedStaff, @Req() req: Request): Promise<void> {
    await this.images.remove({ kind: 'DISH', targetId: id }, actor, getRequestId(req));
  }
}

/** Restaurant logo (decision D1): Owner only; public bucket branding/logo/. */
@Controller('settings/logo')
@Roles('OWNER')
export class LogoController {
  constructor(private readonly images: ImageUploadsService) {}

  @Post('uploads')
  @Throttle({ default: UPLOAD_THROTTLE })
  @Header('Cache-Control', 'no-store')
  async createUpload(@CurrentStaff() actor: AuthenticatedStaff, @Req() req: Request): Promise<UploadIntent> {
    return this.images.createIntent({ kind: 'LOGO', targetId: null }, actor, getRequestId(req));
  }

  @Post('uploads/:uploadId/confirm')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async confirm(
    @Param('uploadId', uuid) uploadId: string,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ logo: ImageView | null }> {
    const { image } = await this.images.confirm({ kind: 'LOGO', targetId: null }, uploadId, actor, getRequestId(req));
    return { logo: image };
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  async remove(@CurrentStaff() actor: AuthenticatedStaff, @Req() req: Request): Promise<void> {
    await this.images.remove({ kind: 'LOGO', targetId: null }, actor, getRequestId(req));
  }
}

/** Public branding for every header (customer and staff). Only the published logo URL; Restonex is the fallback. */
@Controller('branding')
export class BrandingController {
  constructor(
    private readonly images: ImageUploadsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @Public()
  @Throttle({ default: BRANDING_THROTTLE })
  @Header('Cache-Control', 'no-cache')
  async branding(): Promise<{ logoUrl: string | null }> {
    const settings = await this.prisma.restaurantSettings.findUnique({ where: { id: 1 }, select: { logoKey: true } });
    return { logoUrl: this.images.publicUrl(settings?.logoKey) };
  }
}
