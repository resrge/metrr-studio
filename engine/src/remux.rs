//! Remux: copy a recording's video and audio into another container (MKV → MP4) without
//! re-encoding, so it takes seconds and loses nothing. Track names (the mixer strips of an
//! editable recording) come across too.

use ffmpeg_next as ff;
use ff::{codec, encoder, format, media, Dictionary, Rational};

pub struct Remuxed {
    pub seconds: f64,
    pub streams: u32,
}

pub fn remux(input: &str, output: &str) -> Result<Remuxed, String> {
    crate::output::init();
    let mut ictx = format::input(&input).map_err(|e| format!("Can't open {input}: {e}"))?;
    let tmp = format!("{output}.part");
    let container = std::path::Path::new(output).extension().and_then(|e| e.to_str()).unwrap_or("mp4").to_ascii_lowercase();
    let mut octx = format::output_as(&tmp, &container).map_err(|e| format!("Can't write {output}: {e}"))?;

    // Video and audio only: MP4 can't hold everything MKV can (attachments, some subtitles).
    let mut map: Vec<Option<(usize, Rational)>> = vec![None; ictx.nb_streams() as usize];
    let mut n = 0usize;
    for ist in ictx.streams() {
        let kind = ist.parameters().medium();
        if kind != media::Type::Video && kind != media::Type::Audio {
            continue;
        }
        let mut ost = octx.add_stream(encoder::find(codec::Id::None)).map_err(|e| format!("Can't add a track: {e}"))?;
        ost.set_parameters(ist.parameters());
        // Let the new container pick its own codec tag.
        unsafe {
            (*ost.parameters().as_mut_ptr()).codec_tag = 0;
        }
        // Track names: MKV keeps them as "title", MP4 as "handler_name"; set both.
        let mut meta = ist.metadata().to_owned();
        if let Some(title) = ist.metadata().get("title").map(str::to_string) {
            meta.set("handler_name", &title);
        }
        ost.set_metadata(meta);
        map[ist.index()] = Some((n, ist.time_base()));
        n += 1;
    }
    if n == 0 {
        return Err("That file has no video or audio to copy.".into());
    }
    octx.set_metadata(ictx.metadata().to_owned());
    let mut opts = Dictionary::new();
    if container == "mp4" || container == "mov" {
        // The index at the front: the file plays and seeks while it's still downloading.
        opts.set("movflags", "+faststart");
    }
    octx.write_header_with(opts).map_err(|e| format!("Can't start {output}: {e}"))?;

    let out_bases: Vec<Rational> = (0..n).map(|i| octx.stream(i).map(|s| s.time_base()).unwrap_or(Rational(1, 1000))).collect();
    let mut last_dts: Vec<Option<i64>> = vec![None; n];
    let mut end = 0.0f64;
    for (ist, mut packet) in ictx.packets() {
        let Some((oi, in_base)) = map.get(ist.index()).copied().flatten() else { continue };
        packet.rescale_ts(in_base, out_bases[oi]);
        // Some recorders write the odd packet with a repeated timestamp; containers want them
        // strictly increasing.
        if let (Some(dts), Some(prev)) = (packet.dts(), last_dts[oi]) {
            if dts <= prev {
                packet.set_dts(Some(prev + 1));
                if packet.pts().is_some_and(|p| p < prev + 1) {
                    packet.set_pts(Some(prev + 1));
                }
            }
        }
        last_dts[oi] = packet.dts();
        if let Some(pts) = packet.pts() {
            let b = out_bases[oi];
            end = end.max(pts as f64 * b.numerator() as f64 / b.denominator().max(1) as f64);
        }
        packet.set_stream(oi);
        packet.set_position(-1);
        packet.write_interleaved(&mut octx).map_err(|e| format!("Writing failed: {e}"))?;
    }
    octx.write_trailer().map_err(|e| format!("Can't finish {output}: {e}"))?;
    drop(octx);
    std::fs::rename(&tmp, output).map_err(|e| format!("Can't save {output}: {e}"))?;
    Ok(Remuxed { seconds: end, streams: n as u32 })
}
