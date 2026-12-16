# Work around Vulkan SDK 1.4.370+ (SPIRV-Tools#7017) glslc -O failure on legacy
# whisper-rs-sys 0.15.0 set_rows_*_rte shaders (copy_to_quant.comp + rte.glsl).
# Mirrors ggml-vulkan's existing -O opt-out for bf16/rope; auto-no-ops once
# whisper-rs ships whisper.cpp >= 1.9.5 (which removed rte.glsl).
if (GGML_VULKAN)
    set(_oterm_vsg "${CMAKE_SOURCE_DIR}/ggml/src/ggml-vulkan/vulkan-shaders/vulkan-shaders-gen.cpp")
    if (EXISTS "${_oterm_vsg}")
        file(READ "${_oterm_vsg}" _oterm_vsg_src)
        set(_oterm_old "if (!coopmat && name.find(\"bf16\") == std::string::npos && name.find(\"rope\") == std::string::npos)")
        set(_oterm_new "if (!coopmat && name.find(\"bf16\") == std::string::npos && name.find(\"rope\") == std::string::npos && (name.find(\"set_rows\") == std::string::npos || name.find(\"_rte\") == std::string::npos))")
        string(FIND "${_oterm_vsg_src}" "${_oterm_new}" _oterm_already_patched)
        if (_oterm_already_patched EQUAL -1)
            string(REPLACE "${_oterm_old}" "${_oterm_new}" _oterm_vsg_patched "${_oterm_vsg_src}")
            if (NOT _oterm_vsg_patched STREQUAL _oterm_vsg_src)
                file(WRITE "${_oterm_vsg}" "${_oterm_vsg_patched}")
                message(STATUS "OTerm: disabled glslc -O for legacy set_rows_*_rte Vulkan shaders")
            endif()
        endif()
    endif()
endif()
