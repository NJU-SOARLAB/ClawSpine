// Camera-only helper. Writes paired RGB8 and metric Z16 frames to stdout.
#include <librealsense2/rs.hpp>
#include <chrono>
#include <cstdio>
#include <iostream>
#include <thread>

static void write_rows(rs2::video_frame frame, int bytes_per_pixel) {
    const auto *row = static_cast<const unsigned char *>(frame.get_data());
    for (int y = 0; y < frame.get_height(); ++y, row += frame.get_stride_in_bytes()) {
        if (std::fwrite(row, bytes_per_pixel, frame.get_width(), stdout) != static_cast<size_t>(frame.get_width()))
            throw std::runtime_error("camera consumer closed");
    }
}
int main(int argc, char **argv) {
    if (argc != 2) return 2;
    try {
        rs2::log_to_callback(RS2_LOG_SEVERITY_WARN, [](rs2_log_severity, const rs2::log_message &message) {
            std::cerr << message.raw() << '\n';
        });
        rs2::context ctx;
        rs2::device selected;
        for (int i = 0; i < 8 && !selected; ++i) {
            auto devices = ctx.query_devices();
            for (unsigned j = 0; j < devices.size(); ++j) {
                try {
                    auto device = devices[j];
                    const std::string serial = device.get_info(RS2_CAMERA_INFO_SERIAL_NUMBER);
                    std::cerr << "SDK camera " << device.get_info(RS2_CAMERA_INFO_NAME) << " serial " << serial << '\n';
                    if (serial == argv[1]) { selected = device; break; }
                } catch (const rs2::error &e) { std::cerr << e.what() << '\n'; }
            }
            if (!selected) std::this_thread::sleep_for(std::chrono::milliseconds(650));
        }
        if (!selected) throw std::runtime_error("selected D435 unavailable after USB discovery");
        rs2::pipeline pipe(ctx);
        rs2::config cfg;
        cfg.enable_device(argv[1]);
        cfg.enable_stream(RS2_STREAM_COLOR, 640, 480, RS2_FORMAT_RGB8, 15);
        cfg.enable_stream(RS2_STREAM_DEPTH, 640, 480, RS2_FORMAT_Z16, 15);
        pipe.start(cfg);
        rs2::align align(RS2_STREAM_COLOR);
        while (true) {
            const auto frames = align.process(pipe.wait_for_frames());
            const auto color = frames.get_color_frame();
            const auto depth = frames.get_depth_frame();
            if (!color || !depth) continue;
            const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
            const auto k = color.get_profile().as<rs2::video_stream_profile>().get_intrinsics();
            std::printf("D435 %lld %.9g %.9g %.9g %.9g %.9g\n", static_cast<long long>(ms), depth.get_units(), k.fx, k.fy, k.ppx, k.ppy);
            write_rows(color, 3); write_rows(depth, 2); std::fflush(stdout);
            std::this_thread::sleep_for(std::chrono::milliseconds(250));
        }
    } catch (const std::exception &e) { std::cerr << e.what() << '\n'; return 1; }
}
