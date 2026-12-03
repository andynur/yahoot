use std::io::Cursor;

use axum::http::StatusCode;
use image::{
    DynamicImage, ImageDecoder, ImageError, ImageFormat, ImageReader, imageops::FilterType,
};

use crate::http::ApiError;

const MAX_PIXELS: u64 = 40_000_000;
const MAX_EDGE: u32 = 1600;
const QUALITY: f32 = 80.0;

pub fn process(input: Vec<u8>) -> Result<(Vec<u8>, &'static str), ApiError> {
    let format = image::guess_format(&input).map_err(|_| unsupported())?;
    let original = match format {
        ImageFormat::Gif => Some("gif"),
        ImageFormat::Jpeg => Some("jpg"),
        ImageFormat::Png => Some("png"),
        ImageFormat::WebP => Some("webp"),
        ImageFormat::Bmp => None,
        _ => return Err(unsupported()),
    };
    let mut decoder = ImageReader::with_format(Cursor::new(&input), format)
        .into_decoder()
        .map_err(decode_error)?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(too_many_pixels());
    }
    if width == 0 || height == 0 {
        return Err(unreadable());
    }
    if format == ImageFormat::Gif {
        drop(decoder);
        return Ok((input, "gif"));
    }

    let orientation = decoder.orientation().map_err(decode_error)?;
    let mut decoded = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    decoded.apply_orientation(orientation);
    let resized = if decoded.width().max(decoded.height()) > MAX_EDGE {
        decoded.resize(MAX_EDGE, MAX_EDGE, FilterType::Lanczos3)
    } else {
        decoded
    };
    let (width, height) = (resized.width(), resized.height());
    let rgba = resized.into_rgba8();
    let encoded = webp::Encoder::from_rgba(rgba.as_raw(), width, height)
        .encode_simple(false, QUALITY)
        .map_err(|code| ApiError::internal(format_args!("WebP encode failed: {code:?}")))?;

    if let Some(extension) = original
        && encoded.len() >= input.len()
    {
        return Ok((input, extension));
    }
    Ok((encoded.to_vec(), "webp"))
}

pub fn content_type(extension: &str) -> Option<&'static str> {
    match extension {
        "jpg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn decode_error(error: ImageError) -> ApiError {
    match error {
        ImageError::Unsupported(_) => unsupported(),
        ImageError::Limits(_) => too_many_pixels(),
        _ => unreadable(),
    }
}

fn too_many_pixels() -> ApiError {
    ApiError::new(
        StatusCode::UNPROCESSABLE_ENTITY,
        "image resolution is too large",
    )
}

fn unreadable() -> ApiError {
    ApiError::new(
        StatusCode::UNPROCESSABLE_ENTITY,
        "could not read that image",
    )
}

fn unsupported() -> ApiError {
    ApiError::new(
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "only PNG, JPEG, WebP or GIF images",
    )
}
