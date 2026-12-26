.class public Lfixture/DirectLibrary;
.super Ljava/lang/Object;

.method static constructor <clinit>()V
    .registers 2
    const-class v0, Lfixture/DirectLibrary;
    invoke-static {}, Lfixture/Names;->find()Ljava/lang/String;
    move-result-object v1
    invoke-static {v0, v1}, Lcom/sun/jna/Native;->register(Ljava/lang/Class;Ljava/lang/String;)V
    return-void
.end method

.method public static native direct_call(J)I
.end method
