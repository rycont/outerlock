package dev.rycont.outerlock

/** 읽기 전용 토큰은 플랫폼이 시작할 때 채운다(Android: BuildConfig, 데스크톱: 환경변수). */
object Secrets {
    var readToken: String = ""
}
