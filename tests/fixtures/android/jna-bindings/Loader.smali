.class public Lfixture/Loader;
.super Ljava/lang/Object;

.method public static choose(I)Ljava/lang/Object;
    .registers 5
    const-string v0, "unrelated"
    packed-switch p0, :names
    const-string v0, "third"
    goto :load
    :first
    const-string v0, "first"
    goto :load
    :second
    const-string v2, "second"
    move-object v0, v2
    :load
    const-class v1, Lfixture/MappedLibrary;
    invoke-static {v0, v1}, Lcom/sun/jna/Native;->load(Ljava/lang/String;Ljava/lang/Class;)Lcom/sun/jna/Library;
    move-result-object v0
    return-object v0
    :names
    .packed-switch 0x1
        :first
        :second
    .end packed-switch
.end method

.method public static withOptions(Ljava/lang/String;Ljava/lang/Class;Ljava/util/Map;)V
    .registers 3
    invoke-static/range {p0 .. p2}, Lcom/sun/jna/Native;->load(Ljava/lang/String;Ljava/lang/Class;Ljava/util/Map;)Lcom/sun/jna/Library;
    return-void
.end method
