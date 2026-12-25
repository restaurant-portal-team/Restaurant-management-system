import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import { ImageCleanupSweeper } from './image-cleanup.sweeper.js';
import { ImageUploadsService } from './image-uploads.service.js';
import { BrandingController, DishImageController, LogoController, MeController } from './images.controller.js';
import { OBJECT_STORAGE } from './object-storage.js';
import { S3ObjectStorage } from './s3-object-storage.js';

/**
 * Maintenance Phase 3. Global so the menu, staff, kitchen and waiter views can add image URLs without new imports.
 * OBJECT_STORAGE is null when S3_IMAGE_MANAGEMENT_ENABLED is not true: no S3 client is created and no AWS call is made.
 */
@Global()
@Module({
  controllers: [MeController, DishImageController, LogoController, BrandingController],
  providers: [
    {
      provide: OBJECT_STORAGE,
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig, true>) => {
        const images = config.get('IMAGES', { infer: true });
        return images.enabled ? new S3ObjectStorage(images) : null;
      },
    },
    ImageUploadsService,
    ImageCleanupSweeper,
  ],
  exports: [ImageUploadsService],
})
export class ImagesModule {}
