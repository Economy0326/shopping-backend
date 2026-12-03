import {
  BadRequestException,
  Controller,
  FileTypeValidator,
  HttpCode,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAccessGuard } from '../auth/guards/jwt-access.guard';
import { AdminGuard } from '../../shared/guards/admin.guard';

import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';

const r2 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
});

const imageFormats = [
  { mime: 'image/jpeg', extension: 'jpg' },
  { mime: 'image/png', extension: 'png' },
  { mime: 'image/webp', extension: 'webp' },
  { mime: 'image/gif', extension: 'gif' },
].map((format) => ({
  ...format,
  validator: new FileTypeValidator({ fileType: new RegExp(`^${format.mime}$`) }),
}));

@UseGuards(JwtAccessGuard, AdminGuard)
@Controller('admin/uploads')
export class AdminUploadsController {
  @Post()
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 },
    }),
  )
  async upload(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('파일이 필요합니다.');
    }
    const format = imageFormats.find(({ mime }) => mime === file.mimetype);
    if (!format || !(await format.validator.isValid(file))) {
      throw new BadRequestException('JPEG, PNG, WebP 또는 GIF 이미지를 선택하세요.');
    }
    const key = `uploads/${randomUUID()}.${format.extension}`;
    const publicUrl = `${process.env.R2_PUBLIC_URL!.replace(/\/+$/, '')}/${key}`;

    await r2.send(
      new PutObjectCommand({
        Bucket: process.env.R2_BUCKET!,
        Key: key,
        Body: file.buffer,
        ContentType: format.mime,
      }),
    );

    return { url: publicUrl, key };
  }
}
